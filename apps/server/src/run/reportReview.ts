/**
 * A worker's report on a finding intent, and its asynchronous review (findings loop F6b-1).
 *
 * ## The flow, and who owns each part
 *
 * 1. The worker exports its proofs into `proofs/` in its attempt folder and calls
 *    `submit_report`. {@link ReportReview.submit} checks every proof path against the real
 *    folder (no absolute path, no `..`, no link that leads out of `proofs/`, a regular file
 *    each), copies the proofs into a snapshot bit owns — `<target>/reports/<report-id>/` —
 *    so a worker editing a proof later changes nothing that was checked, and writes the
 *    report `received` (`store.beginReport`, one transaction). The call answers the receipt
 *    at once; the review runs in a fiber of this service, never the request's.
 * 2. **Triage**: a fresh session of the goal's triager, exactly as F4 opens one — its own
 *    run row, session, credential (`triager`, the report's id as its claim) and endpoint —
 *    sent one message: the marker results and the requests that show each.
 * 3. **Review**: a fresh session of the goal's report reviewer, in a folder of its own that
 *    bit fills with `report.md` and the proofs, read-only on Claude Code, with its own
 *    credential (`reviewer`) and endpoint (`read_finding`, `submit_verdict`).
 * 4. Each run's verdict is written on its row by the tool; the report is moved by the run
 *    once it has closed (`store.settleReportRun`): to the next stage, accepted (revision 1
 *    of a finding in the same transaction), returned or dismissed. A run with no verdict
 *    counts a failure of its stage; the third fails the review, which waits for the
 *    operator (Re-run, Accept, Return: {@link ReportReview.decide}).
 * 5. An accepted report's proofs are copied into `<workspace>/findings/<finding-id>/proofs/`
 *    after the transaction: into a `.partial-*` folder first, then renamed, then marked —
 *    a crash at any point leaves the finding marked *proofs missing*, retried at startup.
 *
 * ## Telling the worker
 *
 * The verdict reaches the worker as the answer to `await_report_verdict`, which holds for
 * {@link REPORT_VERDICT_HOLD_MS}, or — when its turn has ended, and its attempt is parked
 * on the report — as the first message of its reopened session (findings loop F6c; the
 * supervisor's `wake`). Nothing is pushed into a running turn. What is owed is a
 * `report_wakes` row, written in the verdict's own transaction and marked delivered by
 * whichever of the two delivers it. The intent's chain and the goal loop are told of every
 * settlement ({@link LoopSignals}' `triageSettled`): a report accepted after its worker
 * ended or died still completes the intent.
 *
 * ## Recovery
 *
 * A report a stage runs on and no check runs on in this process is given a fresh session —
 * at startup ({@link ReportReview.begin}, after closing the runs a stopped server left open,
 * which are not counted as failures), and whenever its worker waits for it.
 *
 * ## Run at most
 *
 * A check's session is not an attempt: it claims no intent and no folder, and counts toward
 * neither "Run at most".
 */
import {
  closeSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";

import {
  REPORT_VERDICT_HOLD_MS,
  ReportDecisionRefused,
  bitMcpServerName,
  triagerPillFor,
  type ReportStage,
  type ReportState,
} from "@bit/contracts";
import {
  reportReviewMessage,
  reportTriageMessage,
  permissionsOn,
  roleSystemPrompt,
  sessionPermissions,
  type ReportCheckInput,
} from "@bit/prompts";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Redacted,
} from "effect";

import { logRefusedOpen } from "../harness/harnessFailure";
import { agentNamed } from "../agent/promptTexts";
import { resolveThinkingOptions } from "../harness/modelOptions";
import { askHarnessModels, HarnessResolver } from "../harness/resolver";
import { roleDirectory } from "../harness/roleDirectory";
import { McpCredentials } from "../mcp/credentials";
import { FleetStore, readyForPickup } from "../persistence/fleet";
import { newReportId, newReportRunId } from "../persistence/identifier";
import {
  ReportRefused,
  type ReportMove,
  type ReportRunTrigger,
  type StoredReport,
  reportFieldProblem,
  sentBackCounts,
} from "../persistence/reportStore";
import type { AttemptCaller, ObservationStore } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import {
  PROOFS_FOLDER,
  REPORT_REVIEW_BUDGET_MS,
  REPORT_TRIAGE_BUDGET_MS,
  ReportReview,
  ReportUnavailable,
  verdictAnswerOf,
} from "./reportReviewApi";
import { makeProxyLookups, whyNoVerdict } from "./proxyLookup";
import { LoopSignals, announce } from "./steering";
import { WorkerEndpoints } from "./supervisor";
import {
  checkerInstances,
  noProxyToolReason,
  triagerCatalogue,
} from "./triage";

export * from "./reportReviewApi";

/** How long a harness is given to answer an ask that is not the check itself. */
const ASK_TIMEOUT = Duration.seconds(10);
/** How long `submit_verdict`'s own answer is given to reach the checker. */
const VERDICT_ANSWER_GRACE = Duration.millis(400);
/** How long a checker that has given its verdict is let end its own turn (F4 review 1, N2). */
const VERDICT_LAST_WORDS_MS = 5_000;

/** The most bytes one report's proofs may hold together. */
export const REPORT_PROOFS_MAX_BYTES = 100 * 1024 * 1024;

/** The states a stage runs in. */
const RUNNING: readonly ReportState[] = ["received", "triaging", "reviewing"];
const SETTLED: readonly ReportState[] = ["accepted", "returned", "dismissed"];

/** One proof file, checked: where it is, and its name inside `proofs/`. */
export interface CheckedProof {
  readonly source: string;
  readonly name: string;
  readonly bytes: number;
}

/**
 * Checks a report's proof paths against the attempt's real folder: each must be relative,
 * without `..`, under `proofs/`, and — links followed — a regular file inside the real
 * `proofs/` folder. Answers the files, in the order given and without repeats, or why not.
 * Filesystem reads only; nothing is written.
 */
export const checkProofPaths = (
  folder: string,
  paths: readonly string[],
):
  | { readonly files: readonly CheckedProof[] }
  | { readonly problem: string } => {
  if (paths.length === 0) return { files: [] };
  const root = join(folder, PROOFS_FOLDER);
  let realRoot: string;
  let realFolder: string;
  try {
    realFolder = realpathSync(folder);
    realRoot = realpathSync(root);
  } catch {
    return {
      problem: `there is no ${PROOFS_FOLDER}/ folder in your attempt folder (${folder}). Export your proofs as files into ${PROOFS_FOLDER}/ there first`,
    };
  }
  // F6b-1 review 1, L1: `proofs/` must be a real folder inside the real attempt folder. A
  // `proofs/` that is itself a link — or that a link on the way leads elsewhere — would let
  // files from outside the attempt in, every one of them "inside" the resolved root.
  const ownRoot = join(realFolder, PROOFS_FOLDER);
  if (realRoot !== ownRoot || !lstatSync(ownRoot).isDirectory())
    return {
      problem: `${PROOFS_FOLDER}/ in your attempt folder is a link to somewhere else, not a folder of its own: make ${PROOFS_FOLDER}/ a real folder in your attempt folder and copy the proof files into it`,
    };
  const files: CheckedProof[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const given of paths) {
    const path = given.trim();
    if (path === "") return { problem: "proof_paths names an empty path" };
    if (isAbsolute(path) || /^[A-Za-z]:/u.test(path))
      return {
        problem: `proof path '${given}' is absolute: give it relative to your attempt folder, as ${PROOFS_FOLDER}/<file>`,
      };
    if (path.split(/[\\/]+/u).includes(".."))
      return {
        problem: `proof path '${given}' contains '..': give a file inside ${PROOFS_FOLDER}/ by its own path`,
      };
    const normal = normalize(path);
    if (!normal.startsWith(`${PROOFS_FOLDER}${sep}`))
      return {
        problem: `proof path '${given}' is not inside ${PROOFS_FOLDER}/: export it there and name it as ${PROOFS_FOLDER}/<file>`,
      };
    let real: string;
    try {
      real = realpathSync(join(folder, normal));
    } catch {
      return {
        problem: `proof path '${given}' names no file in your attempt folder`,
      };
    }
    if (!real.startsWith(`${realRoot}${sep}`))
      return {
        problem: `proof path '${given}' leads outside ${PROOFS_FOLDER}/ (a link to somewhere else): copy the file itself into ${PROOFS_FOLDER}/`,
      };
    const stat = statSync(real);
    if (!stat.isFile())
      return {
        problem: `proof path '${given}' is not a file: name each file inside it`,
      };
    const name = normal.slice(PROOFS_FOLDER.length + 1);
    if (seen.has(name)) continue;
    seen.add(name);
    total += stat.size;
    if (total > REPORT_PROOFS_MAX_BYTES)
      return {
        problem: `the proofs come to more than ${String(REPORT_PROOFS_MAX_BYTES / 1024 / 1024)} MB together: keep the ones that show the claim, and cut long captures to what matters`,
      };
    files.push({ source: real, name, bytes: stat.size });
  }
  return { files };
};

/** Copies files into a folder, keeping their names' sub-folders. */
const copyInto = (
  folder: string,
  files: readonly { readonly source: string; readonly name: string }[],
): void => {
  mkdirSync(folder, { recursive: true });
  for (const file of files) {
    const to = join(folder, file.name);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(file.source, to);
  }
};

/** The prefix of the folder a proofs copy is written into before its one rename. */
export const PARTIAL_PREFIX = `${PROOFS_FOLDER}.partial-`;

/** The regular files under a folder, as paths relative to it; `undefined` when anything else is in it. */
const filesUnder = (folder: string, prefix = ""): string[] | undefined => {
  const found: string[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      const inside = filesUnder(join(folder, entry.name), name);
      // An empty folder is nothing a copy leaves either.
      if (inside === undefined || inside.length === 0) return undefined;
      found.push(...inside);
    } else if (entry.isFile()) found.push(name);
    // A link, a FIFO, a device: nothing a copy of proofs leaves.
    else return undefined;
  }
  return found;
};

/** Whether two regular files hold the same bytes. */
const sameBytes = (left: string, right: string): boolean => {
  const size = statSync(left).size;
  if (size !== statSync(right).size) return false;
  const a = openSync(left, "r");
  try {
    const b = openSync(right, "r");
    try {
      const chunk = 64 * 1024;
      const one = Buffer.alloc(chunk);
      const other = Buffer.alloc(chunk);
      for (let at = 0; at < size;) {
        const want = Math.min(chunk, size - at);
        const got = readSync(a, one, 0, want, at);
        if (got === 0 || readSync(b, other, 0, got, at) !== got) return false;
        if (!one.subarray(0, got).equals(other.subarray(0, got))) return false;
        at += got;
      }
      return true;
    } finally {
      closeSync(b);
    }
  } finally {
    closeSync(a);
  }
};

/**
 * Whether a finding's proofs folder is a whole copy of the snapshot (F6b-1 review 1, L2;
 * F6b-2 review 1, L5): exactly the report's proof files, each a regular file holding the
 * **same bytes** as the snapshot's. A folder made by hand, an empty one, one that lost a
 * file, one with a file of the same size and other content, or one with a file the report
 * never listed is not. Reads only.
 *
 * Compared with the snapshot itself rather than a stored hash: the snapshot is what was
 * reviewed, it is still there, and a hash would be one more thing to keep in step with it.
 */
export const proofsCopyComplete = (input: {
  readonly snapshotFolder: string;
  readonly proofFiles: readonly string[];
  readonly proofsFolder: string;
}): boolean => {
  try {
    if (!lstatSync(input.proofsFolder).isDirectory()) return false;
    const there = filesUnder(input.proofsFolder);
    if (there === undefined) return false;
    const listed = new Set(input.proofFiles);
    if (
      there.length !== listed.size ||
      !there.every((name) => listed.has(name))
    )
      return false;
    return input.proofFiles.every((name) =>
      sameBytes(
        join(input.proofsFolder, name),
        join(input.snapshotFolder, PROOFS_FOLDER, name),
      ),
    );
  } catch {
    return false;
  }
};

/**
 * Copies an accepted report's proofs into its finding's folder, crash-safe (F6b-1 D6, review
 * 1 L2/L3): into a `proofs.partial-*` folder first, then one rename onto `proofs/`; the
 * caller marks the finding copied only after this returns. A crash leaves either no
 * `proofs/` or a whole one — never a half-filled `proofs/`.
 *
 * A `proofs/` already there stands only when it is a whole copy of the snapshot
 * ({@link proofsCopyComplete}): a copy that finished before a crash kept it from being
 * marked. Anything else there is bit's own folder in a state no copy leaves, and is
 * replaced. A copy that fails removes its own partial folder before it throws.
 */
export const copyFindingProofs = (input: {
  readonly snapshotFolder: string;
  readonly proofFiles: readonly string[];
  readonly proofsFolder: string;
}): void => {
  if (proofsCopyComplete(input)) return;
  const partial = `${input.proofsFolder}.partial-${String(process.pid)}-${String(Date.now())}`;
  try {
    copyInto(
      partial,
      input.proofFiles.map((name) => ({
        source: join(input.snapshotFolder, PROOFS_FOLDER, name),
        name,
      })),
    );
    rmSync(input.proofsFolder, { recursive: true, force: true });
    renameSync(partial, input.proofsFolder);
  } catch (cause) {
    rmSync(partial, { recursive: true, force: true });
    throw cause;
  }
};

/**
 * Removes the `proofs.partial-*` folders a crash left under a findings folder (F6b-1 review
 * 1, L2): bit's own, never read as proofs, and otherwise kept for good. Run at startup,
 * before any copy of this process can have one open. Answers how many it removed.
 */
export const removeLeftoverPartials = (findingsRoot: string): number => {
  let removed = 0;
  let findings: string[];
  try {
    findings = readdirSync(findingsRoot);
  } catch {
    return 0;
  }
  for (const finding of findings) {
    let entries: string[];
    try {
      entries = readdirSync(join(findingsRoot, finding));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith(PARTIAL_PREFIX)) continue;
      rmSync(join(findingsRoot, finding, entry), {
        recursive: true,
        force: true,
      });
      removed += 1;
    }
  }
  return removed;
};

/**
 * What startup does with one target's reports, in the one order that is safe (F6b-1 review
 * 1, L2; F6b-2 review 1, n7): the runs a stopped server left open are closed, **then the
 * partial copies a crash left are swept, and only then** is any check restarted or any
 * proof copied — a restarted review that accepts at once writes a partial folder of its
 * own, and a sweep after it would take that one too. Its own function so the order has a
 * test (F6b-2 review 2, L2 b). Answers what each step did.
 */
export const pickUpAtStart = <E, R>(steps: {
  readonly closeRuns: Effect.Effect<number, E, R>;
  readonly sweepPartials: Effect.Effect<number, E, R>;
  readonly restartChecks: Effect.Effect<number, E, R>;
  readonly copyProofs: Effect.Effect<number, E, R>;
}) =>
  Effect.gen(function* () {
    const stoppedRuns = yield* steps.closeRuns;
    const partialCopiesRemoved = yield* steps.sweepPartials;
    const restarted = yield* steps.restartChecks;
    const proofsCopied = yield* steps.copyProofs;
    return { stoppedRuns, restarted, proofsCopied, partialCopiesRemoved };
  });

/** The report file a reviewer reads, from the stored report. */
export const reportMarkdown = (report: StoredReport): string =>
  [
    `# Report ${report.reportId}`,
    "",
    `**Claim.** ${report.claim}`,
    "",
    `**Impact.** ${report.impact}`,
    "",
    `**Limitations.** ${report.limitations}`,
    "",
    "## Report",
    "",
    report.body,
    "",
  ].join("\n");

/** What one run of a stage came to, for the pipeline. */
type StageRun =
  | { readonly _tag: "ran"; readonly runId: string }
  | { readonly _tag: "cannot"; readonly reason: string }
  | { readonly _tag: "busy" };

/** The report review service, built: see this module's header. */
export const reportReviewLayer = (options?: {
  readonly triageBudgetMs?: number | undefined;
  readonly reviewBudgetMs?: number | undefined;
  readonly holdMs?: number | undefined;
  readonly lastWordsMs?: number | undefined;
}): Layer.Layer<
  ReportReview,
  never,
  TargetStores | FleetStore | HarnessResolver | McpCredentials | WorkerEndpoints
> =>
  Layer.effect(
    ReportReview,
    Effect.gen(function* () {
      const stores = yield* TargetStores;
      const fleet = yield* FleetStore;
      const resolver = yield* HarnessResolver;
      const credentials = yield* McpCredentials;
      const endpoints = yield* WorkerEndpoints;
      const signals = yield* Effect.serviceOption(LoopSignals);
      const layerScope = yield* Effect.scope;
      const triageBudgetMs = options?.triageBudgetMs ?? REPORT_TRIAGE_BUDGET_MS;
      const reviewBudgetMs = options?.reviewBudgetMs ?? REPORT_REVIEW_BUDGET_MS;
      const holdMs = options?.holdMs ?? REPORT_VERDICT_HOLD_MS;
      const lastWordsMs = options?.lastWordsMs ?? VERDICT_LAST_WORDS_MS;

      /** Reports a pipeline runs on in this process. */
      const driving = new Set<string>();
      /** Each open run's verdict signal, by run id. */
      const verdicts = new Map<string, Deferred.Deferred<void>>();
      /** Each open run's session, for the proxy-lookup guard (Follow-ups F, A). */
      const lookups = makeProxyLookups();
      /** Each report's waiting `await_report_verdict` calls. */
      const waiters = new Map<string, Set<Deferred.Deferred<void>>>();

      const withStore = <A, E>(
        targetId: string,
        use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
      ) => Effect.scoped(Effect.flatMap(stores.open(targetId), use));

      /** Where a finding's proofs go: inside the target's folder, or bit's own for it. */
      const proofsBase = (targetId: string) =>
        Effect.map(
          fleet.target(targetId).pipe(Effect.orElseSucceed(() => undefined)),
          (target) => {
            const base =
              target?.workspacePath ?? fleet.paths.targetDirectory(targetId);
            return (findingId: string) =>
              join(base, "findings", findingId, PROOFS_FOLDER);
          },
        );

      /** The snapshot a report's proofs are copied into at submission. */
      const snapshotOf = (targetId: string, reportId: string) =>
        join(fleet.paths.targetDirectory(targetId), "reports", reportId);

      /** Copies an accepted report's proofs into its finding's folder, and marks them. */
      const copyProofs = (targetId: string, findingId: string) =>
        Effect.gen(function* () {
          const due = (yield* withStore(targetId, (store) =>
            store.findingsMissingProofs(targetId),
          )).find((each) => each.findingId === findingId);
          if (due === undefined) return;
          yield* Effect.try({
            try: () => {
              copyFindingProofs(due);
            },
            catch: (cause) => cause,
          });
          yield* withStore(targetId, (store) =>
            store.markProofsCopied(findingId),
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "an accepted report's proofs could not be copied into its finding's folder; the finding reads proofs missing until the next start retries",
              { targetId, findingId, cause },
            ),
          ),
        );

      /** Tells the chain a report of this intent was settled. */
      const settled = (report: StoredReport) =>
        announce(signals, {
          _tag: "triageSettled",
          targetId: report.targetId,
          goalId: report.goalId,
          intentId: report.intentId,
        });

      /** Wakes the report's waiting `await_report_verdict` calls; whether any was. */
      const wake = (reportId: string) =>
        Effect.gen(function* () {
          const waiting = waiters.get(reportId);
          if (waiting === undefined || waiting.size === 0) return false;
          for (const each of waiting) yield* Deferred.succeed(each, undefined);
          return true;
        });

      /**
       * After a move: an accepted report's proofs are copied; a settled report answers the
       * worker's waiting call, if one waits; and the intent's chain and the goal loop are
       * told, which delivers the verdict to a parked worker.
       */
      const afterMove = (report: StoredReport, move: ReportMove) =>
        Effect.gen(function* () {
          if (!move.moved) return;
          if (move.state === "accepted" && move.findingId !== null)
            yield* copyProofs(report.targetId, move.findingId);
          // With the operator: a waiting worker is answered at once — still no verdict, end
          // your turn — so it parks now rather than at the end of its hold (F6c).
          if (move.state === "review_failed") {
            yield* wake(report.reportId);
            // Heard by YOLO mode, which tries it once more (round yolo1); nothing else moves.
            yield* settled(report);
            return;
          }
          if (!SETTLED.includes(move.state)) return;
          /*
           * A waiting call answers it. None waiting, nothing is pushed into the worker's
           * turn (findings loop F6c): the verdict is owed (`report_wakes`, written with
           * the settlement) and reaches it as the answer to its next wait — or, once its
           * turn has ended and it is parked, as the first message of its reopened
           * session. The loop hears the settlement below and delivers a due wake at once.
           */
          yield* wake(report.reportId);
          yield* settled(report);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "a report's move could not be followed through; its intent is looked at again at the next start",
              { reportId: report.reportId, cause },
            ),
          ),
        );

      /**
       * One run of a stage on a report, to its end. Never fails: whatever goes wrong after
       * the run's row is open is a run with no verdict and a cause; before it, a stage that
       * cannot run. Interruption passes through, after the scope ended the session.
       */
      const runStage = (
        report: StoredReport,
        stage: ReportStage,
        trigger: ReportRunTrigger,
      ): Effect.Effect<StageRun> => {
        const targetId = report.targetId;
        const reportId = report.reportId;
        const role = stage === "triage" ? "triager" : "report_reviewer";
        const who = stage === "triage" ? "triager" : "report reviewer";
        const budgetMs = stage === "triage" ? triageBudgetMs : reviewBudgetMs;
        let opened: string | undefined;
        const cannot = (reason: string): StageRun => ({
          _tag: "cannot",
          reason,
        });
        const body = Effect.gen(function* () {
          const store = yield* stores.open(targetId);
          // 1. Which checker, and where it runs: the goal's own choice, read now.
          const settings = yield* store.goalSettings(report.goalId);
          if (settings === undefined)
            return cannot(
              `the report's goal is gone, so no ${who} is set to check it`,
            );
          const choice =
            stage === "triage"
              ? settings.settings.triager
              : settings.settings.reportReviewer;
          const agent = yield* Effect.result(
            agentNamed(store, targetId, choice.definitionId, role),
          );
          if (agent._tag === "Failure")
            return cannot(
              `its ${who} could not be loaded: ${agent.failure.message}`,
            );
          // The models as the harness says them now (fup, item 1): the one the pill names
          // (fuq, R1-L7).
          yield* askHarnessModels(
            resolver,
            checkerInstances(choice.pill, resolver),
          );
          const pill = triagerPillFor(choice.pill, triagerCatalogue(resolver));
          const chosen = yield* Effect.result(
            resolver.resolve(pill.harness ?? undefined),
          );
          if (chosen._tag === "Failure")
            return cannot(
              `its ${who}'s harness could not be used: ${chosen.failure.message}`,
            );
          const harness = chosen.success.harness;
          const model = pill.model ?? harness.instance.defaultModel;
          const thinking = {
            options: yield* resolveThinkingOptions(
              harness,
              model,
              pill.thinking,
              "a report review",
            ),
          };
          const provenance = harness.modelProvenance(model);
          const ranOn = `'${harness.instance.instanceId}' on model '${model}'`;
          // No proxy read tool, no triager (Follow-ups E, item 3b): it would have nothing
          // to read a cited request with. The report waits for the operator at once.
          if (stage === "triage") {
            const servers = yield* harness.operatorMcpServers;
            if (servers._tag === "listed" && servers.names.length === 0)
              return cannot(
                noProxyToolReason(
                  harness.instance.displayName,
                  harness.instance.instanceId,
                  servers.file,
                ).replace("then Re-triage", "then Re-run"),
              );
          }

          // 2. The row first, then the session it names.
          const runId = newReportRunId();
          const sessionId = harness.newSessionId();
          const started = yield* Effect.result(
            store.startReportRun({
              runId,
              reportId,
              stage,
              trigger,
              definitionId: choice.definitionId,
              harnessSessionId: sessionId,
              instanceId: harness.instance.instanceId,
              driver: harness.instance.driver,
              // What its session is started with below (Follow-ups L, fuh R1-L3).
              permissions: permissionsOn(role, harness.instance.driver),
              providerId: provenance.providerId,
              modelId: provenance.modelId,
              model,
              thinking: thinking.options?.[0]?.value ?? null,
            }),
          );
          if (started._tag === "Failure") {
            yield* Effect.logInfo("a report's check was not started", {
              reportId,
              stage,
              detail: started.failure.message,
            });
            return { _tag: "busy" } satisfies StageRun;
          }
          opened = runId;
          const ran: StageRun = { _tag: "ran", runId };
          let ended: { cause: string; reason: string } | undefined;
          yield* Effect.addFinalizer((exit) =>
            Effect.ignore(
              store.finishReportRun(
                runId,
                ended ??
                  (Exit.hasInterrupts(exit)
                    ? {
                        cause: "stopped",
                        reason:
                          "the check was stopped before it gave a verdict",
                      }
                    : undefined),
              ),
            ),
          );
          const none = (cause: string, reason: string): StageRun => {
            ended = { cause, reason };
            return ran;
          };

          const urls = yield* endpoints.urls;
          const target = yield* fleet.target(targetId);
          const directory = yield* Effect.result(
            roleDirectory({
              ensure: fleet.ensurePlanningDirectory(targetId, runId),
              workspace: target?.workspacePath,
            }),
          );
          if (directory._tag === "Failure")
            return none(
              "failed",
              `its directory could not be used: ${directory.failure.message}`,
            );
          // The reviewer's folder holds what it reads: the report and its proofs.
          const files: string[] = [];
          if (stage === "review") {
            const filled = yield* Effect.result(
              Effect.try({
                try: () => {
                  writeFileSync(
                    join(directory.success, "report.md"),
                    reportMarkdown(report),
                  );
                  copyInto(
                    join(directory.success, PROOFS_FOLDER),
                    report.proofFiles.map((name) => ({
                      source: join(report.snapshotFolder, PROOFS_FOLDER, name),
                      name,
                    })),
                  );
                },
                catch: (cause) =>
                  cause instanceof Error ? cause.message : String(cause),
              }),
            );
            if (filled._tag === "Failure")
              return none(
                "failed",
                `the report's files could not be put in its folder: ${filled.failure}`,
              );
            files.push(
              "report.md",
              ...report.proofFiles.map((name) => `${PROOFS_FOLDER}/${name}`),
            );
          }

          const created = yield* Effect.result(
            harness.createSession({
              title: `${stage === "triage" ? "Report triage" : "Report review"} · ${reportId}`,
              model,
              directory: directory.success,
              sessionId,
              // Read-only on both harnesses: the role's bit tools and the proxy's read
              // tools (on Pi, what their server marks read-only; Follow-ups H) — and, for the
              // reviewer, the files bit just put in its folder, which on Pi is all its
              // `read` reaches.
              permissions: sessionPermissions(role),
              ...(stage === "review" ? { readsOwnFolder: true } : {}),
              systemPrompt: roleSystemPrompt(agent.success.persona, { role }),
              ...(thinking.options === undefined
                ? {}
                : { options: thinking.options }),
            }),
          );
          if (created._tag === "Failure") {
            const reason = `its session on ${ranOn} would not open: ${created.failure.message}`;
            // The harness's refusal, to the error reporter (er fix 1, M3).
            yield* logRefusedOpen(
              "a report check's session would not open",
              { targetId, reportId, runId, stage, reason },
              harness.instance.instanceId,
              created.failure,
            );
            return none("failed", reason);
          }
          const session = created.success;
          if (session.id !== sessionId)
            yield* Effect.ignore(store.bindReportRunSession(runId, session.id));
          yield* Effect.addFinalizer(() =>
            Effect.ignore(
              harness.endSession(session).pipe(Effect.timeout(ASK_TIMEOUT)),
            ),
          );

          // 3. Its own credential, for its own endpoint, revoked when this scope closes.
          const credential = yield* credentials.issue(
            stage === "triage"
              ? { _tag: "triager", targetId, triageId: reportId, runId }
              : { _tag: "reviewer", targetId, reportId, runId },
            budgetMs + 60_000,
          );
          const serverName = bitMcpServerName(runId);
          const registered = yield* Effect.result(
            Effect.acquireRelease(
              harness.registerMcpServer(session.id, serverName, {
                url: stage === "triage" ? urls.triagerMcp : urls.reviewerMcp,
                headers: {
                  authorization: Redacted.make(
                    `Bearer ${Redacted.value(credential.token)}`,
                  ),
                },
                directory: directory.success,
              }),
              () =>
                Effect.ignore(
                  harness.unregisterMcpServer(session.id, serverName),
                ),
            ),
          );
          if (registered._tag === "Failure")
            return none(
              "failed",
              `its tools could not be registered: ${registered.failure.message}`,
            );
          yield* Effect.addFinalizer((exit) =>
            Exit.hasInterrupts(exit) || ended?.cause === "timed_out"
              ? Effect.ignore(
                  harness
                    .interruptSession(session.id)
                    .pipe(Effect.timeout(ASK_TIMEOUT)),
                )
              : Effect.void,
          );

          const given = yield* Deferred.make<void>();
          verdicts.set(runId, given);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              verdicts.delete(runId);
            }),
          );
          // Its messages, for a verdict from a session that has not read the cited
          // requests (Follow-ups F, A; Follow-ups J, R1-L2; Follow-ups L;
          // `proxyLookup.ts`): the report's own, the ids its triager is given. The
          // reviewer reads report.md too (Follow-ups M, item 4); a Pi triager's
          // proxy_unreachable needs the proxy to have failed (item 5).
          yield* lookups.watch(
            runId,
            harness.messages(session.id),
            given,
            report.citedRequests,
            {
              driver: harness.instance.driver,
              files: stage === "review" ? ["report.md"] : [],
            },
          );
          yield* Effect.addFinalizer(() => lookups.forget(runId));

          // 4. The one message.
          const context = yield* store.reportReviewContext(reportId);
          const check: ReportCheckInput = {
            reportId,
            claim: report.claim,
            impact: report.impact,
            limitations: report.limitations,
            markers: context?.markers ?? new Map(),
            markerResults: report.markerResults,
            citedRequests: report.citedRequests,
            identities: report.identities,
          };
          const message =
            stage === "triage"
              ? reportTriageMessage(check)
              : reportReviewMessage({
                  ...check,
                  intentClaim: context?.intentClaim ?? "",
                  files,
                  earlierReturns: context?.earlierReturns ?? [],
                });
          const prompted = yield* Effect.result(
            harness.prompt(session.id, message),
          );
          if (prompted._tag === "Failure") {
            const reason = `${ranOn} would not take its message: ${prompted.failure.message}`;
            // The harness's refusal, to the error reporter (er fix 1, M3).
            yield* logRefusedOpen(
              "a report check's session would not take its message",
              { targetId, reportId, runId, stage, reason },
              harness.instance.instanceId,
              prompted.failure,
            );
            return none("failed", reason);
          }

          // 5. Its verdict, the end of its turn without one, or the budget.
          const waited = yield* Effect.raceFirst(
            Effect.as(Deferred.await(given), "verdict" as const),
            Effect.as(
              Effect.result(harness.waitForIdle(session.id)),
              "idle" as const,
            ),
          ).pipe(Effect.timeoutOption(Duration.millis(budgetMs)));
          if (Option.isSome(waited) && waited.value === "verdict") {
            yield* Effect.sleep(VERDICT_ANSWER_GRACE);
            yield* Effect.ignore(harness.waitForIdle(session.id)).pipe(
              Effect.timeoutOption(Duration.millis(lastWordsMs)),
            );
          }
          const answered = yield* store.reportRun(runId);
          if (answered?.verdict != null) return ran;
          if (Option.isNone(waited))
            return none(
              "timed_out",
              `the ${who} gave no verdict within ${String(Math.round(budgetMs / 1000))} seconds`,
            );
          const status = yield* Effect.result(
            Effect.timeout(harness.sessionStatus(session.id), ASK_TIMEOUT),
          );
          // What its last tool call was refused with, when it was (round goaldef, part D).
          const why = yield* whyNoVerdict(harness.messages(session.id));
          return none(
            "failed",
            `its session on ${ranOn} ended without a verdict${
              status._tag === "Success" &&
              status.success.outcome !== undefined &&
              status.success.outcome !== "succeeded"
                ? ` (the harness reports it ${status.success.outcome})`
                : ""
            }${why}`,
          );
        });
        return Effect.scoped(body).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.as(
                  Effect.logError("a report's check failed", {
                    reportId,
                    stage,
                    cause,
                  }),
                  opened === undefined
                    ? cannot(
                        "the check could not be run: an error inside bit, logged by the server",
                      )
                    : ({ _tag: "ran", runId: opened } satisfies StageRun),
                ),
          ),
        );
      };

      /** Runs a report's stages until it is settled, fails, or another check holds it. */
      const pipeline = (
        targetId: string,
        reportId: string,
        trigger: ReportRunTrigger,
      ) =>
        Effect.gen(function* () {
          let next = trigger;
          // Two stages, each at most its failures' worth of runs: a bound, never reached.
          for (let guard = 0; guard < 12; guard += 1) {
            const report = yield* withStore(targetId, (store) =>
              store.report(reportId),
            );
            if (report === undefined || !RUNNING.includes(report.state)) return;
            const stage: ReportStage =
              report.state === "reviewing" ? "review" : "triage";
            const run = yield* runStage(report, stage, next);
            if (run._tag === "busy") return;
            if (run._tag === "cannot") {
              const failed = yield* withStore(targetId, (store) =>
                store.failReportStage(reportId, stage, run.reason),
              );
              if (failed) {
                yield* Effect.logInfo(
                  "a report's check could not be run; it waits for the operator",
                  { reportId, stage, reason: run.reason },
                );
                yield* wake(reportId);
                yield* settled(report);
              }
              return;
            }
            const proofsFolderOf = yield* proofsBase(targetId);
            const move = yield* withStore(targetId, (store) =>
              store.settleReportRun(run.runId, proofsFolderOf),
            );
            yield* Effect.logInfo("a report's check ended", {
              reportId,
              stage,
              state: move.state,
            });
            yield* afterMove(report, move);
            if (!move.runAgain) return;
            next = move.stage === stage ? "retry" : "submit";
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logError(
                  "a report's review stopped on an error; it is picked up when its worker waits for it or at the next start",
                  { reportId, cause },
                ),
          ),
        );

      /** Starts a report's pipeline in this service's scope, unless one runs on it. */
      const drive = (
        targetId: string,
        reportId: string,
        trigger: ReportRunTrigger,
      ): Effect.Effect<void> =>
        Effect.suspend(() => {
          // Taken with no yield between the look and the mark.
          if (driving.has(reportId)) return Effect.void;
          driving.add(reportId);
          return Effect.asVoid(
            Effect.forkIn(
              pipeline(targetId, reportId, trigger).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    driving.delete(reportId);
                  }),
                ),
              ),
              layerScope,
            ),
          );
        });

      const unavailable = (what: string) => (cause: unknown) =>
        new ReportUnavailable({
          detail: `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
        });

      const submit: ReportReview["Service"]["submit"] = (caller, input) =>
        Effect.gen(function* () {
          const store = yield* stores
            .open(caller.targetId)
            .pipe(
              Effect.mapError(
                unavailable(
                  "this target's database could not be opened, so nothing was recorded",
                ),
              ),
            );
          const asUnavailable = Effect.mapError((failure: unknown) =>
            failure instanceof ReportRefused
              ? failure
              : unavailable(
                  "the report could not be recorded; send it again under the same operation_id",
                )(failure),
          );
          // A retry under the same operation id is answered from the row: nothing copied.
          const prior = yield* store
            .reportReceipt(caller.callerScope, input.operationId)
            .pipe(asUnavailable);
          if (prior !== undefined)
            return yield* store
              .beginReport(caller, input, {
                reportId: prior.reportId,
                snapshotFolder: "",
                proofFiles: [],
                harnessSessionId: null,
              })
              .pipe(asUnavailable);
          const fieldProblem = reportFieldProblem(input);
          if (fieldProblem !== undefined)
            return yield* new ReportRefused({
              reason: "invalid",
              detail: fieldProblem,
            });
          // The proofs, checked against the attempt's real folder and copied into bit's.
          const attempt = (yield* store
            .attemptsForIntent(caller.intentId)
            .pipe(asUnavailable)).find((row) => row.id === caller.attemptId);
          const folder = attempt?.folder ?? null;
          const checked =
            folder === null
              ? input.proofPaths.length === 0
                ? { files: [] }
                : {
                    problem:
                      "your attempt has no folder of its own, so there is no proofs/ folder to export into",
                  }
              : checkProofPaths(folder, input.proofPaths);
          if ("problem" in checked)
            return yield* new ReportRefused({
              reason: "invalid",
              detail: `${checked.problem}. Nothing was recorded: submit again under a new operation_id`,
            });
          const reportId = newReportId();
          const snapshotFolder = snapshotOf(caller.targetId, reportId);
          yield* Effect.try({
            try: () => {
              copyInto(join(snapshotFolder, PROOFS_FOLDER), checked.files);
            },
            catch: unavailable(
              "the proofs could not be copied into bit's own folder, so nothing was recorded",
            ),
          });
          const receipt = yield* store
            .beginReport(caller, input, {
              reportId,
              snapshotFolder,
              proofFiles: checked.files.map((file) => file.name),
              harnessSessionId: caller.harnessSessionId,
            })
            .pipe(
              asUnavailable,
              Effect.tapError(() =>
                Effect.sync(() => {
                  rmSync(snapshotFolder, { recursive: true, force: true });
                }).pipe(Effect.ignore),
              ),
            );
          if (!receipt.replayed)
            yield* drive(caller.targetId, receipt.reportId, "submit");
          // Two calls under one operation id raced past the replay read (F6b-1 review 1,
          // n3): the one answered from the other's row leaves no snapshot of its own.
          else if (receipt.reportId !== reportId)
            yield* Effect.ignore(
              Effect.try(() => {
                rmSync(snapshotFolder, { recursive: true, force: true });
              }),
            );
          return receipt;
        }).pipe(Effect.scoped);

      /** The answer for a report as it stands, and its worker marked told when settled. */
      const answerFor = (caller: AttemptCaller, report: StoredReport) =>
        Effect.gen(function* () {
          // Which return or dismissal of its session this is, and how many dismissals the
          // session has had: the one count (review 1, L3), over the intent's reports — a
          // worker session stays on one intent.
          const sentBack =
            report.state === "dismissed" || report.state === "returned"
              ? sentBackCounts(
                  yield* withStore(report.targetId, (store) =>
                    store.reportsOfIntent(report.intentId),
                  ),
                ).get(report.reportId)
              : undefined;
          const dismissals =
            report.state === "dismissed" ? (sentBack?.ofSession ?? 0) : 0;
          // The verdict has reached its worker: the wake it was owed is delivered.
          if (SETTLED.includes(report.state))
            yield* withStore(report.targetId, (store) =>
              store.markWakesDelivered([report.reportId], {
                attemptId: caller.attemptId,
                by: "await",
              }),
            );
          const yolo =
            report.state === "review_failed"
              ? yield* withStore(report.targetId, (store) =>
                  store.yoloOf(report.goalId),
                )
              : undefined;
          return verdictAnswerOf(
            report,
            dismissals,
            sentBack?.count ?? null,
            yolo !== undefined,
          );
        });

      const awaitVerdict: ReportReview["Service"]["awaitVerdict"] = (
        caller,
        reportId,
      ) =>
        Effect.gen(function* () {
          const read = withStore(caller.targetId, (store) =>
            store.report(reportId),
          );
          const report = yield* read;
          if (
            report === undefined ||
            report.targetId !== caller.targetId ||
            report.intentId !== caller.intentId
          )
            return yield* new ReportRefused({
              reason: "not_found",
              detail: `no report '${reportId}' of your intent is recorded. Give the report_id submit_report answered`,
            });
          // Settled, or with the operator (L4): answered at once.
          if (!RUNNING.includes(report.state))
            return yield* answerFor(caller, report);
          const wake = yield* Deferred.make<void>();
          const set = waiters.get(reportId) ?? new Set();
          set.add(wake);
          waiters.set(reportId, set);
          return yield* Effect.gen(function* () {
            // A stage with no check running here gets a fresh one (a restart's, or one
            // that died with its process).
            if (RUNNING.includes(report.state))
              yield* drive(caller.targetId, reportId, "restart");
            const now = yield* read;
            if (now !== undefined && !RUNNING.includes(now.state))
              return yield* answerFor(caller, now);
            yield* Deferred.await(wake).pipe(
              Effect.timeoutOption(Duration.millis(holdMs)),
            );
            const after = yield* read;
            return yield* answerFor(caller, after ?? report);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                set.delete(wake);
                if (set.size === 0) waiters.delete(reportId);
              }),
            ),
          );
        }).pipe(
          Effect.mapError((failure) =>
            failure instanceof ReportRefused
              ? failure
              : unavailable(
                  "the report could not be read; call await_report_verdict again",
                )(failure),
          ),
        );

      const decide: ReportReview["Service"]["decide"] = (
        targetId,
        reportId,
        decision,
      ) =>
        Effect.gen(function* () {
          const proofsFolderOf = yield* proofsBase(targetId);
          const before = yield* withStore(targetId, (store) =>
            store.report(reportId),
          );
          const move = yield* withStore(targetId, (store) =>
            store.decideReport(targetId, reportId, decision, proofsFolderOf),
          );
          if (decision.action === "rerun")
            yield* drive(targetId, reportId, "operator");
          else if (before !== undefined) yield* afterMove(before, move);
          return move;
        }).pipe(
          Effect.mapError((failure) =>
            failure._tag === "ReportRefused"
              ? new ReportDecisionRefused({
                  reason:
                    failure.reason === "not_found" ||
                    failure.reason === "not_waiting" ||
                    failure.reason === "invalid"
                      ? failure.reason
                      : "busy",
                  detail: failure.detail,
                })
              : new ReportDecisionRefused({
                  reason: "busy",
                  detail: `the decision could not be recorded: ${failure instanceof Error ? failure.message : String(failure)}`,
                }),
          ),
        );

      const tryOnceMore: ReportReview["Service"]["tryOnceMore"] = (
        targetId,
        reportId,
      ) =>
        Effect.gen(function* () {
          if (driving.has(reportId)) return false;
          const proofsFolderOf = yield* proofsBase(targetId);
          yield* withStore(targetId, (store) =>
            store.decideReport(
              targetId,
              reportId,
              { action: "rerun" },
              proofsFolderOf,
              true,
            ),
          );
          yield* drive(targetId, reportId, "yolo");
          return true;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.as(
              Effect.logInfo("a report was not run once more", {
                reportId,
                cause,
              }),
              false,
            ),
          ),
        );

      const begin: ReportReview["Service"]["begin"] = Effect.gen(function* () {
        const targets = yield* fleet
          .targets()
          .pipe(Effect.orElseSucceed(() => []));
        for (const target of targets) {
          if (target.archivedAt !== undefined) continue;
          const targetId = target.targetId;
          // Unavailable (folder gone, migration failed): the UI says so; nothing to pick up.
          if (!(yield* readyForPickup(fleet, targetId))) continue;
          yield* Effect.gen(function* () {
            const findingsRoot = dirname(
              dirname((yield* proofsBase(targetId))("_")),
            );
            const picked = yield* pickUpAtStart({
              // Runs a stopped server left open: closed, and not counted as failures.
              closeRuns: withStore(targetId, (store) =>
                store.closeOpenReportRuns(targetId),
              ).pipe(Effect.map((stopped) => stopped.length)),
              sweepPartials: Effect.try(() =>
                removeLeftoverPartials(findingsRoot),
              ).pipe(Effect.orElseSucceed(() => 0)),
              restartChecks: Effect.gen(function* () {
                const inFlight = yield* withStore(targetId, (store) =>
                  store.reportsInFlight(targetId),
                );
                for (const report of inFlight)
                  yield* drive(targetId, report.reportId, "restart");
                return inFlight.length;
              }),
              // Proofs a stop caught between acceptance and their copy.
              copyProofs: Effect.gen(function* () {
                const due = yield* withStore(targetId, (store) =>
                  store.findingsMissingProofs(targetId),
                );
                for (const finding of due)
                  yield* copyProofs(targetId, finding.findingId);
                return due.length;
              }),
            });
            if (Object.values(picked).some((count) => count > 0))
              yield* Effect.logInfo(
                "reports left by a stopped server were picked up",
                { targetId, ...picked },
              );
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(
                "a target's reports could not be picked up at start",
                { targetId, cause },
              ),
            ),
          );
        }
      });

      return ReportReview.of({
        submit,
        awaitVerdict,
        verdictGiven: (runId) =>
          Effect.suspend(() => {
            const given = verdicts.get(runId);
            return given === undefined
              ? Effect.void
              : Effect.asVoid(Deferred.succeed(given, undefined));
          }),
        proxyNotLookedUp: lookups.refuse,
        decide,
        tryOnceMore,
        checking: (reportId) => driving.has(reportId),
        begin,
        holdMs,
      });
    }),
  );
