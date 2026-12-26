/**
 * What {@link App} does, against a control plane that is not there.
 *
 * These are tests of the *state machine*, not of the screens. Nothing here renders a
 * component, looks at an element or needs a DOM — every assertion is about a field the
 * screens read, and the screens reading them correctly is a separate tier with a
 * separate harness. The division is deliberate rather than incidental: everything below
 * has been verified by one person driving a browser by hand up to now, and a browser is
 * the slowest possible way to find out that a 401 on the probe lands in the wrong state.
 *
 * **Runes in a `bun test` process.** `app.svelte.ts` is a compiler input, so it is
 * compiled on the way in — see `test/runes.ts`, preloaded by `bunfig.toml`. The module
 * under test is the module that ships.
 *
 * **Every test owns its own `App` and its own double**, built by {@link open} below.
 * A shared one would make the stale-row tests depend on the order they run in, which is
 * exactly the kind of result that is worse than no test at all.
 */
import { describe, expect, test } from "bun:test";
import {
  GoalBriefingRefused,
  GoalConversationRefused,
  GoalNotFound,
  GoalRefused,
  IntentRefused,
  LIVE_SILENCE_LIMIT_SECONDS,
  PathRefused,
  PlanRefused,
  RunRefused,
  SessionRefused,
  TargetNotFound,
  TargetRefused,
  TargetUnavailable,
  Unauthenticated,
  type LiveItem,
  type LiveUsage,
} from "@bit/contracts";

import { App, fromSummary } from "../src/lib/app.svelte";
import { pathOf, placeOf } from "../src/lib/place";
import { FakeCountdown } from "./fakeCountdown";
import {
  AT,
  FakeServer,
  attemptNarration,
  folderListing,
  goalBriefingView,
  goalConversationView,
  goalTurnAccepted,
  goalView,
  harnessInstance,
  intentView,
  liveActivity,
  liveCursor,
  liveItem,
  liveOpened,
  ok,
  planRoundStarted,
  planRoundView,
  refused,
  runStarted,
  runningRound,
  sessionProbe,
  targetCreated,
  targetSummary,
  targetView,
  unreachable,
  replayItem,
} from "./fakeServer";

/** A chat group's rows from this tab's own feed, everything the replay did not bring. */
const liveRows = <Row extends { readonly key: string }>(
  group: { readonly rows: readonly Row[] } | undefined,
): Row[] => (group?.rows ?? []).filter((row) => !row.key.startsWith("replay:"));

/**
 * Lets everything already in flight finish.
 *
 * `openTarget` is deliberately fire-and-forget — the screen switches first and the
 * counts follow, so the frame is up while the request is going — which means a test has
 * to wait for work it was not handed a promise for. A macrotask drains the whole
 * microtask queue behind it, so this says "let the open settle" without a test having to
 * know how many awaits deep the client happens to be.
 */
const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

/**
 * An app, the double it talks to, and the schedule it arms timers on.
 *
 * The third is new and only one thing uses it — the live transcript's silence watchdog —
 * but it is handed to every instance so that a test which does not care about timers still
 * cannot accidentally arm a real forty-second one.
 */
const open = (): { app: App; fake: FakeServer; clock: FakeCountdown } => {
  const fake = new FakeServer();
  const clock = new FakeCountdown();
  return { app: new App(fake, clock), fake, clock };
};

/**
 * Signs in and lands on the target rail, so a test about something later can start
 * there.
 *
 * It goes through `connect()` rather than assigning `screen = "welcome"`, because
 * several of the things under test downstream — the harness list, the token, the rail —
 * are things `connect()` puts in place, and a test that set the screen by hand would be
 * testing against a state the app never actually reaches.
 */
const signIn = async (app: App): Promise<void> => {
  app.password = "correct-horse";
  await app.connect();
};

/* ── Connect ─────────────────────────────────────────────────────────────────── */

describe("connect", () => {
  /**
   * The division the typed refusal exists for. A wrong password is an *answer*, and it
   * belongs on the password field; the Connect screen renders the two against different
   * inputs, so getting this wrong attaches a reason to the wrong thing.
   */
  test("a refused password is a refusal, against the password field", async () => {
    const { app, fake } = open();
    fake.onOpenSession = () =>
      refused(
        new SessionRefused({
          reason: "invalid_password",
          detail: "that is not the password this server printed",
        }),
      );

    app.password = "wrong";
    await app.connect();

    expect(app.connectError).toBe("password");
    expect(app.screen).toBe("connect");
    // Cleared, so the field is not sitting there inviting a second submit of the same
    // thing — and so nothing claims a session was created.
    expect(app.password).toBe("");
    expect(fake.token).toBeUndefined();
    expect(fake.countOf("setToken")).toBe(0);
  });

  test("a transport failure is unreachable, against the URL field", async () => {
    const { app, fake } = open();
    fake.onOpenSession = () => unreachable("Failed to fetch");

    app.serverUrl = "http://127.0.0.1:9999";
    app.password = "correct-horse";
    await app.connect();

    expect(app.connectError).toBe("unreachable");
    expect(app.connectDetail).toBe("Failed to fetch");
    expect(app.screen).toBe("connect");
    // Kept, unlike the refusal above: the password was never judged, so re-submitting
    // the same one once the server is up is the right next move.
    expect(app.password).toBe("correct-horse");
    expect(fake.token).toBeUndefined();
  });

  test("a session opens, and the rail and the harness list come with it", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onHarnesses = () =>
      ok([harnessInstance({ instanceId: "claude-code" })]);

    await signIn(app);

    expect(app.screen).toBe("welcome");
    expect(app.connectError).toBe("none");
    expect(fake.token).toBe("token-1");
    expect(app.targets.map((target) => target.id)).toEqual(["acme-corp"]);
    expect(app.harnesses.map((entry) => entry.instanceId)).toEqual([
      "claude-code",
    ]);
  });

  test("an empty password asks the server nothing", async () => {
    const { app, fake } = open();
    await app.connect();
    expect(fake.countOf("openSession")).toBe(0);
    expect(app.connectError).toBe("none");
  });
});

/* ── Resuming a session ──────────────────────────────────────────────────────── */

describe("restore", () => {
  test("a probe that succeeds resumes the session", async () => {
    const { app, fake } = open();
    fake.stored = "token-from-a-reload";
    fake.onProbe = () => ok(sessionProbe({ workspaceRoot: "/work" }));
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);

    await app.restore();

    expect(app.screen).toBe("welcome");
    expect(app.connectError).toBe("none");
    expect(fake.token).toBe("token-from-a-reload");
    expect(app.targets.map((target) => target.id)).toEqual(["acme-corp"]);
    // The probe is the only thing that knows where the folder picker should start.
    expect(app.dialogRoot).toBe("/work");
  });

  /**
   * A stored token says only that this browser once had a session (round "lan": kept in
   * `localStorage`, and stored by the server across restarts). It may have been signed
   * out elsewhere or ended by a password change, which the server answers `unknown`, or
   * have run out, `expired`. Either clears it and lands on Connect with its own sentence,
   * never a silent form.
   */
  test("a probe refused as unknown clears the token and returns to Connect as revoked", async () => {
    const { app, fake } = open();
    fake.stored = "a-token-signed-out-elsewhere";
    fake.onProbe = () => refused(new Unauthenticated({ reason: "unknown" }));

    await app.restore();

    expect(app.screen).toBe("connect");
    expect(app.connectError).toBe("revoked");
    expect(fake.token).toBeUndefined();
    expect(fake.countOf("targets")).toBe(0);
  });

  test("a probe refused as expired clears the token and returns to Connect as expired", async () => {
    const { app, fake } = open();
    fake.stored = "a-token-thirty-days-unused";
    fake.onProbe = () => refused(new Unauthenticated({ reason: "expired" }));

    await app.restore();

    expect(app.screen).toBe("connect");
    expect(app.connectError).toBe("expired");
    expect(fake.token).toBeUndefined();
  });

  /**
   * The asymmetry with the test above, and the reason the two are not one branch: an
   * unreachable server has not said anything about the token, so throwing it away would
   * turn one failed request into a sign-out the operator did not earn.
   */
  test("a probe that cannot reach the server keeps the token", async () => {
    const { app, fake } = open();
    fake.stored = "still-good-for-all-we-know";
    fake.onProbe = () => unreachable("ECONNREFUSED");

    await app.restore();

    expect(app.screen).toBe("connect");
    expect(app.connectError).toBe("unreachable");
    expect(app.connectDetail).toBe("ECONNREFUSED");
    expect(fake.token).toBe("still-good-for-all-we-know");
  });

  test("signing out ends the session on the server, then forgets the token here (round lan)", async () => {
    const { app, fake } = open();
    fake.stored = "a-live-token";
    fake.onProbe = () => ok(sessionProbe());
    await app.restore();
    expect(app.screen).not.toBe("connect");

    await app.signOutNow();

    expect(fake.countOf("signOut")).toBe(1);
    expect(app.screen).toBe("connect");
    expect(app.connectError).toBe("none");
    expect(fake.token).toBeUndefined();
  });

  test("nothing stored asks the server nothing", async () => {
    const { app, fake } = open();
    await app.restore();
    expect(fake.countOf("probe")).toBe(0);
    expect(app.screen).toBe("connect");
  });
});

/* ── The target rail ─────────────────────────────────────────────────────────── */

describe("targets", () => {
  test("the rail is what the registry holds", async () => {
    const { app, fake } = open();
    fake.onTargets = () =>
      ok([
        targetSummary({
          id: "acme-corp",
          name: "acme-corp",
          scopeNote: "*.acme.test",
          workspacePath: "/work/acme-corp",
        }),
        targetSummary({
          id: "scratch",
          name: "scratch",
          scopeNote: "",
          // No workspace: the row falls back to the data directory it was given.
          workspacePath: null,
          dataDirectory: "/fleet/scratch",
        }),
      ]);

    await signIn(app);

    expect(app.targets.map((target) => target.id)).toEqual([
      "acme-corp",
      "scratch",
    ]);
    expect(app.targets[0]?.path).toBe("/work/acme-corp");
    expect(app.targets[1]?.path).toBe("/fleet/scratch");
    // An empty scope note is shown as a dash rather than as blank space.
    expect(app.targets[1]?.scope).toBe("—");
    // The first row is selected so the rail is never pointing at nothing.
    expect(app.selectedId).toBe("acme-corp");
  });

  /**
   * The rail's whole job in the partial-failure policy: one target whose file will not
   * open stays visible, dimmed, carrying the server's own sentence. A row that vanished
   * would leave the operator with nothing to act on and no way to find out why.
   */
  test("an unavailable target stays listed, with the server's own sentence", async () => {
    const { app, fake } = open();
    fake.onTargets = () =>
      ok([
        targetSummary({
          id: "internal-api",
          available: false,
          unavailableReason: "folder_missing",
          detail: "the workspace folder /work/internal-api is gone",
        }),
      ]);

    await signIn(app);

    expect(app.targets).toHaveLength(1);
    expect(app.targets[0]?.status).toBe("missing");
    expect(app.targets[0]?.detail).toBe(
      "the workspace folder /work/internal-api is gone",
    );
  });

  /**
   * The same distinction one level down. `TargetUnavailable` is about *this* target, so
   * the answer is shown on this target's header; bouncing to the list would answer a
   * question the operator did not ask.
   */
  test("opening an unavailable target stays on it and says why", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "internal-api" })]);
    fake.onTarget = () =>
      refused(
        new TargetUnavailable({
          reason: "database_missing",
          targetId: "internal-api",
          detail: "hunt.sqlite is not where the registry says it is",
        }),
      );

    await signIn(app);
    app.openTarget("internal-api");
    await settle();

    expect(app.screen).toBe("target");
    expect(app.viewState).toBe("unavailable");
    expect(app.viewDetail).toBe(
      "hunt.sqlite is not where the registry says it is",
    );
  });

  test("a target the server does not have lands back on the list", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onTarget = () =>
      refused(
        new TargetNotFound({
          reason: "unknown_target",
          targetId: "ghost",
          detail: "no target 'ghost' is registered",
        }),
      );

    await signIn(app);
    // Through the navigation, because a refresh of a target that is not in view does
    // nothing at all now — a stale link is something the operator *opens*.
    app.openTarget("ghost");
    await settle();

    expect(app.screen).toBe("welcome");
    expect(app.viewState).toBe("empty");
  });

  test("a coarse relative time, from a clock the caller supplies", () => {
    const row = (ago: number) =>
      fromSummary(targetSummary({ lastActivityAt: AT - ago }), AT).lastActivity;
    expect(row(0)).toBe("now");
    expect(row(5 * 60_000)).toBe("5m");
    expect(row(3 * 3_600_000)).toBe("3h");
    expect(row(6 * 86_400_000)).toBe("6d");
  });
});

/* ── The New target screen ───────────────────────────────────────────────────── */

describe("new target", () => {
  /** Walks the page to the point where `createTarget()` will do something. */
  const choose = async (app: App, path: string): Promise<void> => {
    await signIn(app);
    app.openNewTarget();
    await settle();
    app.chooseFolder(path);
  };

  test("a folder that is already a target offers the one holding it", async () => {
    const { app, fake } = open();
    fake.onCreateTarget = () =>
      refused(
        new TargetRefused({
          reason: "duplicate_workspace",
          targetId: "acme-corp",
          detail: "/work/acme-corp is already registered as 'acme-corp'",
        }),
      );

    await choose(app, "/work/acme-corp");
    await app.createTarget();

    expect(app.createState).toBe("duplicate");
    expect(app.duplicateOf).toBe("acme-corp");
    expect(app.createDetail).toBe(
      "/work/acme-corp is already registered as 'acme-corp'",
    );
    // The page stays up: there is an offer on it to accept.
    expect(app.screen).toBe("new-target");
  });

  test("a folder the server may not read is denied, in its words", async () => {
    const { app, fake } = open();
    fake.onCreateTarget = () =>
      refused(
        new PathRefused({
          reason: "denied",
          path: "/work/locked",
          detail: "the server has no permission to read that folder",
        }),
      );

    await choose(app, "/work/locked");
    await app.createTarget();

    expect(app.createState).toBe("denied");
    expect(app.createDetail).toBe(
      "the server has no permission to read that folder",
    );
  });

  /**
   * The refusal the operator could not have predicted from the picker.
   *
   * Its own state because the two neighbouring ones are both wrong for it. "Already a
   * target" would offer to open an id nobody registered — which is what the previous
   * mapping did with any reason it had not heard of, since `duplicate` was its default —
   * and "that folder cannot be read" invites a retry that cannot work: the folder is
   * perfectly readable and still cannot hold a target.
   */
  test("a folder holding the server's own fleet root is unusable, not a duplicate", async () => {
    const { app, fake } = open();
    const detail =
      "/work contains this server's fleet root /work/.runtime/hunt, so this target's own directory /work/.runtime/hunt/targets/demo would sit inside the folder where its workers run";
    fake.onCreateTarget = () =>
      refused(
        new TargetRefused({
          reason: "workspace_contains_fleet_root",
          targetId: "demo",
          detail,
        }),
      );

    await choose(app, "/work");
    await app.createTarget();

    expect(app.createState).toBe("unusable");
    // No offer to open anything: the id in the refusal is the one that was *not* created.
    expect(app.duplicateOf).toBe("");
    expect(app.createDetail).toBe(detail);
    // The page stays up, with the server's sentence on it.
    expect(app.screen).toBe("new-target");
    expect(app.targets).toEqual([]);
  });

  /**
   * A problem with the name is a problem with the name.
   *
   * It used to land on `denied` — "that folder cannot be used", three sentences about the
   * folder for a fault in a different field — and `denied` disables Create, so correcting
   * the name changed nothing the operator could see or press. Both halves are asserted:
   * which state it is, and that editing the name leaves the form usable again.
   */
  test("a name the server will not take is a name refusal, and editing the name clears it", async () => {
    const { app, fake } = open();
    fake.onCreateTarget = () =>
      refused(
        new TargetRefused({
          reason: "invalid_name",
          targetId: "",
          detail: "a target name may not contain a path separator",
        }),
      );

    await choose(app, "/work/odd name");
    await app.createTarget();

    expect(app.createState).toBe("invalid-name");
    expect(app.duplicateOf).toBe("");

    // The field that fixes it is on screen, and touching it withdraws a refusal that was
    // about the string it no longer holds.
    app.dialogName = "odd-name";
    expect(app.createState).toBe("idle");
    expect(app.createDetail).toBe("");
  });

  /**
   * The exit the refusal offers, walked.
   *
   * "Choose another folder" opens the picker; the picker's Path field is a form that
   * navigates on submit; "Use this folder" closes it. Every one of those steps worked and
   * the sequence did not: the picker handed back the folder selected *before* the
   * navigation, which was the refused one, so the form came back unchanged with the
   * refusal still on it and Create still disabled. This drives the sequence rather than
   * asserting the states, because each state was already correct on its own.
   */
  test("typing a path in the picker and using it recovers from a refusal", async () => {
    const { app, fake } = open();
    fake.onCreateTarget = () =>
      refused(
        new TargetRefused({
          reason: "workspace_contains_fleet_root",
          targetId: "work",
          detail: "/work is /work/.runtime/hunt/targets/work or above it",
        }),
      );

    await choose(app, "/work");
    await app.createTarget();
    expect(app.createState).toBe("unusable");

    app.openFolderPicker();
    await settle();
    // What the Path field does on submit, with the server answering about the folder asked
    // for — and not about the one the form is holding.
    fake.onFolders = () =>
      ok(
        folderListing({
          path: "/work/hunts/acme",
          parent: "/work/hunts",
          entries: [],
        }),
      );
    await app.browseTo("/work/hunts/acme");
    app.useChosenFolder();

    expect(app.folderPickerOpen).toBe(false);
    expect(app.dialogChosen).toBe("/work/hunts/acme");
    // The name follows the folder, as it does for a row clicked in the list.
    expect(app.dialogName).toBe("acme");
    expect(app.createState).toBe("idle");
    expect(app.createDetail).toBe("");
  });

  /**
   * Cancel means cancel, which is what the picker's own selection buys.
   *
   * The selection and the form's folder were one field, so this could not be asked: every
   * click in the tree edited the form. Now a selection is the modal's, and abandoning it
   * leaves the folder and the name the operator already had.
   */
  /**
   * Confirming the folder that is already there is not an edit.
   *
   * "Use this folder" now always commits, which is what clears a refusal — so it must not
   * also re-propose a name over one the operator has typed, and must not withdraw a
   * refusal that is still true of the folder it is about. Both would be new defects
   * introduced by the fix for the dead end.
   */
  test("using the folder the form already has keeps the name and the refusal", async () => {
    const { app, fake } = open();
    fake.onCreateTarget = () =>
      refused(
        new TargetRefused({
          reason: "workspace_contains_fleet_root",
          targetId: "work",
          detail: "/work is /work/.runtime/hunt/targets/work or above it",
        }),
      );

    await choose(app, "/work");
    app.dialogName = "Acme Corp";
    await app.createTarget();
    expect(app.createState).toBe("unusable");

    app.openFolderPicker();
    await settle();
    app.useChosenFolder();

    expect(app.dialogName).toBe("Acme Corp");
    expect(app.createState).toBe("unusable");
  });

  test("a selection abandoned with Cancel leaves the form's folder alone", async () => {
    const { app } = open();
    await choose(app, "/work/acme-corp");
    app.dialogName = "Acme Corp";

    app.openFolderPicker();
    await settle();
    app.selectFolder("/work/elsewhere");
    app.folderPickerOpen = false;

    expect(app.dialogChosen).toBe("/work/acme-corp");
    expect(app.dialogName).toBe("Acme Corp");
  });

  /**
   * The one that is **not** an error, and the reason this is worth a test of its own.
   * A target whose database will not migrate is still created, recorded and listed —
   * that is the fleet's partial-failure policy — so the dialog learns about it from a
   * *successful* response carrying `available: false`, not from a refusal.
   */
  test("a target that was created but will not open reports the failure", async () => {
    const { app, fake } = open();
    const broken = targetSummary({
      id: "example",
      name: "example",
      available: false,
      unavailableReason: "never_migrated",
      detail: 'migrate failed: Migration "1_delegation_memory_slice" failed',
    });
    fake.onCreateTarget = () => ok(targetCreated({ target: broken }));
    fake.onTargets = () => ok([broken]);

    await choose(app, "/work/example");
    await app.createTarget();

    expect(app.createState).toBe("failed");
    expect(app.createDetail).toBe(
      'migrate failed: Migration "1_delegation_memory_slice" failed',
    );
    // Up, so the operator reads why — and listed, because it does exist.
    expect(app.screen).toBe("new-target");
    expect(app.targets.map((target) => target.id)).toEqual(["example"]);
    expect(app.targets[0]?.status).toBe("missing");
  });

  test("a target that is created appears on the rail and is selected", async () => {
    const { app, fake } = open();
    const created = targetSummary({ id: "example", name: "example" });
    fake.onCreateTarget = () => ok(targetCreated({ target: created }));
    // The rail is re-read rather than appended to locally, so this is what it becomes.
    fake.onTargets = () => ok([created]);

    await choose(app, "/work/example");
    await app.createTarget();

    // No links, so no import: the page is left behind and the target is open.
    expect(app.screen).toBe("target");
    expect(app.createState).toBe("idle");
    expect(app.targets.map((target) => target.id)).toEqual(["example"]);
    expect(app.selectedId).toBe("example");
  });
});

/* ── Runs ────────────────────────────────────────────────────────────────────── */

describe("runs", () => {
  /** Signs in and opens one target, which is where a run can be started from. */
  const onTarget = async (id = "acme-corp"): Promise<[App, FakeServer]> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id, name: id })]);
    fake.onHarnesses = () => ok([harnessInstance()]);
    await signIn(app);
    app.openTarget(id);
    await settle();
    return [app, fake];
  };

  test("a run that starts hands back an attempt and shows as running", async () => {
    const [app, fake] = await onTarget();
    fake.onStartRun = () =>
      ok(runStarted({ attemptId: "attempt-7", targetId: "acme-corp" }));

    app.runIntentId = "intent-1";
    await app.startRun();

    // Its attempt card takes over (bug-forge C2): focused, on its intent.
    expect(app.attemptFocus?.attemptId).toBe("attempt-7");
    // Cleared only once the server accepted it.
    expect(app.runIntentId).toBe("");
    expect(app.runDetail).toBe("");
    const started = fake.calls.find((call) => call.method === "startRun");
    // The intent, by id: there is no free text in a run any more.
    expect(started?.args[2]).toBe("intent-1");
    expect(app.starting).toBe(false);
  });

  /**
   * Two of the refusals the run box exists to show. Both are normal answers rather than
   * faults, and in both cases the intent the box is aimed at has to stay aimed at — a box
   * that emptied optimistically would make the operator find their intent again every time.
   */
  test.each([
    [
      "target_at_capacity",
      "target 'acme-corp' runs at most 1 attempt at once across its goals, and 1 is running: attempt att_1 (intent int_1, goal goal_1)",
    ],
    ["harness_not_ready", "Claude Code is configured but not authenticated"],
  ] as const)("a %s refusal surfaces its text", async (reason, detail) => {
    const [app, fake] = await onTarget();
    fake.onStartRun = () => refused(new RunRefused({ reason, detail }));

    app.runIntentId = "intent-1";
    await app.startRun();

    expect(app.runDetail).toBe(detail);
    expect(app.runIntentId).toBe("intent-1");
    expect(app.attemptFocus).toBeNull();
  });
});

/* ── Intents ─────────────────────────────────────────────────────────────────── */

describe("intents", () => {
  /** Signs in, opens a target holding one goal, and opens that goal. */
  const onGoal = async (
    held: Parameters<typeof intentView>[0][] = [],
    goal: Parameters<typeof goalView>[0] = {},
  ): Promise<[App, FakeServer]> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onHarnesses = () => ok([harnessInstance()]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1", ...goal })] });
    fake.onIntents = (_baseUrl, _targetId, goalId) =>
      ok({ intents: held.map((over) => intentView({ goalId, ...over })) });
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();
    return [app, fake];
  };

  test("opening a goal reads its intents, and only that goal's", async () => {
    const [app, fake] = await onGoal([
      { intentId: "intent-a" },
      { intentId: "intent-b", status: "claimed", claimedByAttemptId: "att-1" },
    ]);
    expect(app.intentsState).toBe("ready");
    expect(app.intents.map((intent) => intent.intentId)).toEqual([
      "intent-a",
      "intent-b",
    ]);
    expect(app.intentsGoalId).toBe("goal_1");
    expect(fake.calls.find((call) => call.method === "intents")?.args).toEqual([
      expect.any(String),
      "acme-corp",
      "goal_1",
    ]);

    // Leaving the goal leaves its intents behind, so another goal's heading is never over
    // them.
    app.closeGoal();
    expect(app.intents).toEqual([]);
    expect(app.intentsGoalId).toBe("");
  });

  test("an answer for a goal the operator has left is dropped", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({
        goals: [
          goalView({ targetId, goalId: "goal_1" }),
          goalView({ targetId, goalId: "goal_2" }),
        ],
      });
    fake.onIntents = (_baseUrl, _targetId, goalId) =>
      ok({
        intents: [intentView({ goalId, intentId: `intent_of_${goalId}` })],
      });
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    const release = fake.hold("intents");
    app.openGoal("goal_1");
    app.openGoal("goal_2");
    release();
    await settle();
    expect(app.intents.map((intent) => intent.intentId)).toEqual([
      "intent_of_goal_2",
    ]);
  });

  test("a failed read says so, in the server's words", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = () => ok({ goals: [goalView()] });
    fake.onIntents = () =>
      refused(
        new GoalNotFound({
          targetId: "acme-corp",
          goalId: "goal_1",
          detail: "no goal 'goal_1' is recorded in this target",
        }),
      );
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();
    expect(app.intentsState).toBe("failed");
    expect(app.intentsDetail).toContain("no goal 'goal_1'");
  });

  test("adding an intent sends the question trimmed with its anchors, dimension and node paths — one a line, trimmed, blank lines dropped — and no id", async () => {
    const [app, fake] = await onGoal();
    app.openIntentForm();
    app.intentQuestion = "  Is rollover measured?  ";
    app.toggleAnchor("obs_1");
    app.toggleAnchor("obs_2");
    app.toggleAnchor("obs_1");
    app.intentDimension = "obs_2#u0";
    app.intentNodes =
      "  shop.test:8080 \n\nGET shop.test:8080/api/orders/{id}\n";
    await app.createIntent();

    const sent = fake.calls.find((call) => call.method === "createIntent");
    expect(sent?.args[3]).toEqual({
      question: "Is rollover measured?",
      anchorObservationIds: ["obs_2"],
      addressesDimension: "obs_2#u0",
      nodes: ["shop.test:8080", "GET shop.test:8080/api/orders/{id}"],
    });
    // The row is on screen at once and the form is closed and empty.
    expect(app.intents.map((intent) => intent.question)).toEqual([
      "Is rollover measured?",
    ]);
    expect(app.intentFormOpen).toBe(false);
    expect(app.intentQuestion).toBe("");
    expect(app.intentAnchors).toEqual([]);
    expect(app.intentNodes).toBe("");
  });

  test("no node typed is sent as an empty list: whether none is allowed is the server's to say (a tree with no node yet)", async () => {
    const [app, fake] = await onGoal();
    app.openIntentForm();
    app.intentQuestion = "q";
    await app.createIntent();
    expect(
      (
        fake.calls.find((call) => call.method === "createIntent")?.args[3] as {
          nodes: unknown;
        }
      ).nodes,
    ).toEqual([]);
  });

  test("no dimension is sent as null, not as an empty string", async () => {
    const [app, fake] = await onGoal();
    app.openIntentForm();
    app.intentQuestion = "q";
    await app.createIntent();
    expect(
      (
        fake.calls.find((call) => call.method === "createIntent")?.args[3] as {
          addressesDimension: unknown;
        }
      ).addressesDimension,
    ).toBeNull();
  });

  test("a blank question asks the server nothing and keeps the form open", async () => {
    const [app, fake] = await onGoal();
    app.openIntentForm();
    app.intentQuestion = "   ";
    await app.createIntent();
    expect(fake.countOf("createIntent")).toBe(0);
    expect(app.intentFormOpen).toBe(true);
    expect(app.intentCreateDetail).toContain("needs a question");
  });

  test("an anchoring refusal is shown as the server wrote it, and nothing typed is lost", async () => {
    const [app, fake] = await onGoal();
    const sentence =
      "anchor 'intent-1' is an intent and cannot anchor an intent. Leave anchorObservationIds empty for a new top-level direction.";
    fake.onCreateIntent = () =>
      refused(new IntentRefused({ reason: "invalid", detail: sentence }));
    app.openIntentForm();
    app.intentQuestion = "Follow up?";
    app.toggleAnchor("intent-1");
    await app.createIntent();

    // Verbatim: the sentence is the instruction.
    expect(app.intentCreateDetail).toBe(sentence);
    expect(app.intentFormOpen).toBe(true);
    expect(app.intentQuestion).toBe("Follow up?");
    expect(app.intentAnchors).toEqual(["intent-1"]);
    expect(app.intents).toEqual([]);
    expect(app.intentCreating).toBe(false);
  });

  test("the form offers the goal's observations as anchors when it opens", async () => {
    const [app, fake] = await onGoal();
    fake.onGoalObservations = () =>
      ok({
        observations: [
          {
            observationId: "obs_1",
            intentId: "intent-1",
            testedClaim: "The limiter resets per window.",
            resultLine: null,
            outcome: "positive",
            untestedDimensions: [{ address: "obs_1#u0", text: "rollover" }],
            attemptId: "att-1",
            assets: [],
          },
        ],
      });
    app.openIntentForm();
    await settle();
    expect(app.goalObservationsState).toBe("ready");
    expect(app.goalObservations.map((entry) => entry.observationId)).toEqual([
      "obs_1",
    ]);
  });

  test("a failed channels read keeps the section, drops the states, says what failed and tries again (4b L3)", async () => {
    const { app, fake, clock } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();
    fake.onPlannerChannels = (_b, _t, goalId) =>
      ok({
        goalId,
        questions: [],
        notes: [
          {
            noteId: "pn_1",
            goalId,
            number: 1,
            text: "Try two sessions.",
            intentIds: [],
            harnessSessionId: null,
            chatTitle: null,
            sentAt: 1,
            state: "waiting",
            resolution: null,
            rounds: [],
          },
        ],
      });
    await app.loadPlannerChannels("goal_1");
    expect(app.plannerChannels?.notes).toHaveLength(1);
    // A 500: the server answered, so it is not "no server answered".
    fake.onPlannerChannels = () =>
      unreachable(
        "ResponseError: StatusCode: non 2xx status code (500 GET http://x)",
      );
    await app.loadPlannerChannels("goal_1");
    expect(app.plannerChannels?.notes).toHaveLength(1);
    expect(app.plannerChannelsStale).toBe(true);
    expect(app.plannerChannelsDetail).toContain(
      "The server could not read this goal's planner questions and notes",
    );
    expect(app.plannerChannelsDetail).not.toContain("No server answered");
    // And it is read again on its own.
    fake.onPlannerChannels = (_b, _t, goalId) =>
      ok({ goalId, questions: [], notes: [] });
    const before = fake.countOf("plannerChannels");
    const retry = clock.live.find((armed) => armed.ms === 5_000);
    expect(retry).toBeDefined();
    retry?.fire();
    await settle();
    expect(fake.countOf("plannerChannels")).toBeGreaterThan(before);
    expect(app.plannerChannelsStale).toBe(false);
  });

  // A start, a pause and a resume made elsewhere each re-read the open goal (4b L4), keyed
  // on the item's `goalStatus`, not its words: the first Start's headline "Goal started"
  // was missed when the match was on the headline (bug-forge A fix 1, M1).
  for (const [moved, headline, status] of [
    ["start", "Goal started", "running"],
    ["pause", "Goal paused", "paused"],
    ["resume", "Goal resumed", "running"],
  ] as const) {
    test(`a ${moved} made elsewhere re-reads the open goal and its planner channels (4b L4)`, async () => {
      const [, fake] = await onGoal([{ intentId: "intent-a" }]);
      fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
      await settle();
      const goals = fake.countOf("goal");
      const channels = fake.countOf("plannerChannels");
      fake.watch.send(
        liveItem({
          id: "record:e9",
          sequence: 9,
          kind: "record.other",
          attemptId: null,
          headline,
          goalStatus: { goalId: "goal_1", status },
        }),
      );
      await settle();
      expect(fake.countOf("goal")).toBe(goals + 1);
      expect(fake.countOf("plannerChannels")).toBe(channels + 1);
    });
  }

  test("while the open goal winds down, a round settling re-reads it, so its agents' count moves; with no wind-down it does not (slice 6d)", async () => {
    const winding = {
      windDown: {
        why: "paused" as const,
        startedAt: AT,
        agents: 2,
        deadlineAt: AT + 300_000,
      },
      status: "paused" as const,
    };
    const settledItem = (sequence: number) =>
      liveItem({
        id: `record:e${String(sequence)}`,
        sequence,
        kind: "plan.round.settled",
        attemptId: null,
        headline: "Planner round settled",
      });
    for (const [goal, more] of [
      [winding, 1],
      [{}, 0],
    ] as const) {
      const { app, fake } = open();
      fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
      fake.onHarnesses = () => ok([harnessInstance()]);
      fake.onGoals = (_baseUrl, targetId) =>
        ok({ goals: [goalView({ targetId, goalId: "goal_1", ...goal })] });
      fake.onGoal = (_baseUrl, targetId) =>
        ok(goalView({ targetId, goalId: "goal_1", ...goal }));
      await signIn(app);
      app.openTarget("acme-corp");
      await settle();
      app.openGoal("goal_1");
      await settle();
      fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
      await settle();
      const before = fake.countOf("goal");
      fake.watch.send(settledItem(9));
      await settle();
      expect(fake.countOf("goal")).toBe(before + more);
    }
  });

  test("a goal status item re-reads only its own goal, and words alone re-read nothing", async () => {
    const [, fake] = await onGoal([{ intentId: "intent-a" }]);
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    await settle();
    const before = fake.countOf("goal");
    // Another goal of the same target started.
    fake.watch.send(
      liveItem({
        id: "record:e9",
        sequence: 9,
        kind: "record.other",
        attemptId: null,
        headline: "Goal started",
        goalStatus: { goalId: "goal_2", status: "running" },
      }),
    );
    // An item that only reads like one is not one.
    fake.watch.send(
      liveItem({
        id: "record:e10",
        sequence: 10,
        kind: "record.other",
        attemptId: null,
        headline: "Goal paused",
      }),
    );
    await settle();
    expect(fake.countOf("goal")).toBe(before);
  });

  test("Reject… asks first: nothing is sent until it is confirmed, and the reason goes with it", async () => {
    const [app, fake] = await onGoal([{ intentId: "intent-a" }]);
    app.openIntentDialog({ kind: "reject", intentId: "intent-a" });
    expect(app.intentDialog?.kind).toBe("reject");
    // Opening the dialog is not the act.
    expect(fake.countOf("rejectIntent")).toBe(0);

    app.intentDialogText = "  Billing writes are out of scope.  ";
    await app.submitIntentDialog();

    const sent = fake.calls.find((call) => call.method === "rejectIntent");
    expect(sent?.args[2]).toBe("intent-a");
    expect(sent?.args[3]).toEqual({
      reason: "Billing writes are out of scope.",
    });
    expect(app.intents.map((intent) => intent.status)).toEqual(["rejected"]);
    // Closed and cleared, so the next one does not inherit this one's reason.
    expect(app.intentDialog).toBeNull();
    expect(app.intentDialogText).toBe("");
  });

  test("closing the dialog sends nothing and forgets the reason", async () => {
    const [app, fake] = await onGoal([{ intentId: "intent-a" }]);
    app.openIntentDialog({ kind: "reject", intentId: "intent-a" });
    app.intentDialogText = "changed my mind";
    app.closeIntentDialog();
    expect(app.intentDialog).toBeNull();
    expect(app.intentDialogText).toBe("");
    expect(fake.countOf("rejectIntent")).toBe(0);
    app.openIntentDialog({ kind: "reject", intentId: "intent-a" });
    expect(app.intentDialogText).toBe("");
  });

  test("Reject… with a reason of three words sends nothing and says what a reason must name; four words padded with whitespace are sent (thin briefing 4)", async () => {
    const [app, fake] = await onGoal([{ intentId: "intent-a" }]);
    app.openIntentDialog({ kind: "reject", intentId: "intent-a" });
    app.intentDialogText = " out \n of\t scope ";
    await app.submitIntentDialog();
    expect(fake.countOf("rejectIntent")).toBe(0);
    expect(app.intentDialogDetail).toBe(
      "Say what exactly must not be tested and why, in at least four words. The planner reads this reason as closing this intent only, so a vague reason can shut off directions you still want.",
    );
    app.intentDialogText = "\n host x  out of \n";
    await app.submitIntentDialog();
    expect(
      fake.calls.find((call) => call.method === "rejectIntent")?.args[3],
    ).toEqual({ reason: "host x  out of" });
  });

  test("Reject… with no reason sends nothing and says a reason is needed", async () => {
    const [app, fake] = await onGoal([{ intentId: "intent-a" }]);
    app.openIntentDialog({ kind: "reject", intentId: "intent-a" });
    app.intentDialogText = "   ";
    await app.submitIntentDialog();
    expect(fake.countOf("rejectIntent")).toBe(0);
    expect(app.intentDialogDetail).toContain("Say why");
    expect(app.intentDialog?.kind).toBe("reject");
  });

  test("a refused reject stays in the dialog with the server's words, and re-reads the list", async () => {
    const [app, fake] = await onGoal([{ intentId: "intent-a" }]);
    fake.onRejectIntent = () =>
      refused(
        new IntentRefused({
          reason: "not_rejectable",
          detail: "intent intent-a is claimed: attempt att-9 is running it",
        }),
      );
    app.openIntentDialog({ kind: "reject", intentId: "intent-a" });
    app.intentDialogText = "No, this one must not run.";
    const before = fake.countOf("intents");
    await app.submitIntentDialog();
    expect(app.intentDialogDetail).toContain("att-9");
    expect(app.intentDialog?.kind).toBe("reject");
    // The likeliest cause is another tab having started it, so the row is re-read.
    expect(fake.countOf("intents")).toBe(before + 1);
  });

  test("Suggest a worker… sends the pill and the why, and the row shows the longer chain", async () => {
    const [app, fake] = await onGoal([{ intentId: "intent-a" }]);
    app.openIntentDialog({ kind: "suggest", intentId: "intent-a" });
    app.intentDialogPill = {
      harness: "pi",
      model: "zai/glm-5",
      thinking: "high",
    };
    app.intentDialogText = "A third model.";
    await app.submitIntentDialog();
    const sent = fake.calls.find((call) => call.method === "suggestWorker");
    expect(sent?.args[3]).toEqual({
      definitionId: "worker",
      pill: { harness: "pi", model: "zai/glm-5", thinking: "high" },
      why: "A third model.",
    });
    expect(app.intents[0]?.chain.map((worker) => worker.from)).toEqual([
      "default",
      "operator",
    ]);
  });

  test("Stop worker… sends its reason with the stop; Resume sends the chosen worker", async () => {
    const [app, fake] = await onGoal([
      {
        intentId: "intent-a",
        status: "claimed",
        claimedByAttemptId: "att-1",
      },
    ]);
    app.openIntentDialog({
      kind: "stop",
      intentId: "intent-a",
      attemptId: "att-1",
    });
    app.intentDialogText = "Strayed.";
    await app.submitIntentDialog();
    const stop = fake.calls.find((call) => call.method === "stopRun");
    expect(stop?.args.slice(1)).toEqual(["acme-corp", "att-1", "Strayed."]);

    app.openIntentDialog({
      kind: "resume",
      intentId: "intent-a",
      attemptId: "att-1",
    });
    app.intentDialogWorker = 0;
    await app.submitIntentDialog();
    const resume = fake.calls.find((call) => call.method === "resumeIntent");
    expect(resume?.args[3]).toEqual({ fromAttemptId: "att-1", workerIndex: 0 });
  });

  test("a stop the goal agent's approved request got to first says when, in the operator's own time zone, against the intent (slice 6b)", async () => {
    const [app, fake] = await onGoal([
      {
        intentId: "intent-a",
        status: "claimed",
        claimedByAttemptId: "att-1",
      },
    ]);
    const approvedAt = Date.UTC(2026, 10, 9, 21, 5);
    fake.onStopRun = () =>
      ok({
        attemptId: "att-1",
        targetId: "acme-corp",
        harnessSessionId: "harness-session-1",
        status: "stopped",
        credentialsRevoked: 0,
        stoppedAt: AT,
        alreadyStoppedAtGoalAgentRequest: approvedAt,
      });
    app.openIntentDialog({
      kind: "stop",
      intentId: "intent-a",
      attemptId: "att-1",
    });
    app.intentDialogText = "Strayed.";
    await app.submitIntentDialog();

    expect(app.intentMoveDetailId).toBe("intent-a");
    expect(app.intentMoveDetail).toStartWith(
      "Already stopped at the goal agent's request (your approval ",
    );
    expect(app.intentMoveDetail).toEndWith(
      "). Your own stop and its reason were not recorded.",
    );
    expect(app.intentMoveDetail).not.toContain("UTC");
  });

  test("a run starts from the intent aimed at, which is then cleared and re-read as claimed", async () => {
    const [app, fake] = await onGoal([{ intentId: "intent-a" }]);
    app.chooseRun("intent-a");
    expect(app.runIntent?.intentId).toBe("intent-a");
    fake.onStartRun = () =>
      ok(runStarted({ attemptId: "attempt-7", intentId: "intent-a" }));
    const before = fake.countOf("intents");

    await app.startRun();

    expect(fake.calls.find((call) => call.method === "startRun")?.args[2]).toBe(
      "intent-a",
    );
    expect(app.runIntentId).toBe("");
    expect(app.attemptFocus?.attemptId).toBe("attempt-7");
    // The row has to stop offering a run: it is claimed now, and only the server knows.
    expect(fake.countOf("intents")).toBe(before + 1);
  });

  test("a start with nothing aimed at asks the server nothing", async () => {
    const [app, fake] = await onGoal([{ intentId: "intent-a" }]);
    await app.startRun();
    expect(fake.countOf("startRun")).toBe(0);
  });

  test("a refused run keeps the intent aimed at, shows the reason, and re-reads the list", async () => {
    const [app, fake] = await onGoal([{ intentId: "intent-a" }]);
    fake.onStartRun = () =>
      refused(
        new RunRefused({
          reason: "intent_not_open",
          detail:
            "intent intent-a cannot be claimed: it is claimed by attempt att-3",
        }),
      );
    app.chooseRun("intent-a");
    const before = fake.countOf("intents");
    await app.startRun();
    expect(app.runDetail).toContain("att-3");
    expect(app.runIntentId).toBe("intent-a");
    expect(fake.countOf("intents")).toBe(before + 1);
  });

  test("a suggestion that could not be honoured is reported with where the run went", async () => {
    const [app, fake] = await onGoal([{ intentId: "intent-a" }]);
    fake.onStartRun = () =>
      ok(
        runStarted({
          attemptId: "attempt-7",
          intentId: "intent-a",
          instanceId: "pi",
          instanceFallback: {
            requested: "claude-code",
            reason: "claude-code is configured but would not start",
          },
        }),
      );
    app.chooseRun("intent-a");
    await app.startRun();
    expect(app.runFallback).toEqual({
      requested: "claude-code",
      reason: "claude-code is configured but would not start",
      ranOn: "pi",
      intentId: "intent-a",
    });
    // And a run that needed no fallback says nothing.
    app.chooseRun("intent-a");
    fake.onStartRun = () => ok(runStarted({ attemptId: "attempt-8" }));
    await app.startRun();
    expect(app.runFallback).toBeNull();
  });

  test("the run box is aimed at an intent of the goal on screen and no other", async () => {
    const [app] = await onGoal([{ intentId: "intent-a" }]);
    app.chooseRun("intent-a");
    app.closeGoal();
    expect(app.runIntentId).toBe("");
    expect(app.runIntent).toBeUndefined();
  });

  test("the record saying a run settled re-reads the intents, but only once history has arrived", async () => {
    const [, fake] = await onGoal([{ intentId: "intent-a" }]);
    // History replays on opening: none of it may cause a request per item.
    fake.watch.send(liveOpened({ from: 0, latest: 2 }));
    fake.watch.send(
      liveItem({ id: "record:e1", sequence: 1, kind: "run.settled" }),
    );
    expect(fake.countOf("intents")).toBe(1);

    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    const before = fake.countOf("intents");
    fake.watch.send(
      liveItem({ id: "record:e2", sequence: 2, kind: "run.settled" }),
    );
    await settle();
    expect(fake.countOf("intents")).toBe(before + 1);

    // An unrelated record does not.
    fake.watch.send(
      liveItem({ id: "record:e3", sequence: 3, kind: "observation.recorded" }),
    );
    await settle();
    expect(fake.countOf("intents")).toBe(before + 1);
  });
});

/* ── Refreshing is not navigating ────────────────────────────────────────────── */

/**
 * A run finishing its round trip must not move the operator.
 *
 * `startRun` and `stopRun` both refresh the target's counts at their tails, because a
 * run writes rows before it is answered. The refresh used to be the same method that
 * navigates, so it assigned `viewTargetId` on the way in — and a round trip is long
 * enough for the operator to have clicked something else. The header's own guard held,
 * so no wrong numbers were ever rendered; what moved was everything keyed off
 * `viewTargetId` that has no second guard. The composer would show the *other* target's
 * run as running, offer its transcript, and aim Stop at its attempt, all while a
 * different target was on screen.
 *
 * That is misattribution at the UI layer, which is the thing this product is built
 * against, so both call sites are pinned here rather than just the one that is easier to
 * provoke.
 */
describe("goals", () => {
  /** Signs in and opens one target, with the goals the server is told to hold. */
  const onTarget = async (
    held: Parameters<typeof goalView>[0][] = [],
    id = "acme-corp",
  ): Promise<[App, FakeServer]> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id, name: id })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: held.map((over) => goalView({ targetId, ...over })) });
    await signIn(app);
    app.openTarget(id);
    await settle();
    return [app, fake];
  };

  test("opening a target lands on Goals and reads that target's goals", async () => {
    const [app, fake] = await onTarget([
      { goalId: "goal_a", title: "Auth" },
      { goalId: "goal_b" },
    ]);
    expect(app.navItem).toBe("goals");
    expect(app.goalsState).toBe("ready");
    expect(app.goals.map((goal) => goal.goalId)).toEqual(["goal_a", "goal_b"]);
    expect(app.goalsTargetId).toBe("acme-corp");
    // The sidebar's number is the list's length, not the intent count it used to borrow.
    expect(app.goalCount).toBe(2);
    expect(fake.countOf("goals")).toBe(1);
  });

  test("a target with no goals is an empty ready list, not a loading one", async () => {
    const [app] = await onTarget([]);
    expect(app.goalsState).toBe("ready");
    expect(app.goals).toEqual([]);
    expect(app.goalCount).toBe(0);
  });

  test("a failed read says so and keeps the sentence", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = () =>
      refused(
        new TargetUnavailable({
          reason: "database_missing",
          targetId: "acme-corp",
          detail: "hunt.sqlite is not there",
        }),
      );
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    expect(app.goalsState).toBe("failed");
    expect(app.goalsDetail).toBe("hunt.sqlite is not there");
  });

  test("another target's goals are cleared before the new answer, and never shown under it", async () => {
    const { app, fake } = open();
    fake.onTargets = () =>
      ok([targetSummary({ id: "alpha" }), targetSummary({ id: "beta" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({
        goals: [goalView({ targetId, goalId: `goal_of_${targetId}` })],
      });
    await signIn(app);
    app.openTarget("alpha");
    await settle();
    expect(app.goals.map((goal) => goal.goalId)).toEqual(["goal_of_alpha"]);

    const release = fake.hold("goals");
    app.openTarget("beta");
    // Between the two answers there is nothing of alpha's on screen.
    expect(app.goals).toEqual([]);
    expect(app.goalCount).not.toBe(1);
    release();
    await settle();
    expect(app.goals.map((goal) => goal.goalId)).toEqual(["goal_of_beta"]);
    expect(app.goalsTargetId).toBe("beta");
  });

  test("an answer for a target the operator has left is dropped", async () => {
    const { app, fake } = open();
    fake.onTargets = () =>
      ok([targetSummary({ id: "alpha" }), targetSummary({ id: "beta" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: `goal_of_${targetId}` })] });
    await signIn(app);
    const release = fake.hold("goals");
    app.openTarget("alpha");
    app.openTarget("beta");
    release();
    await settle();
    expect(app.goals.map((goal) => goal.goalId)).toEqual(["goal_of_beta"]);
  });

  test("creating a goal sends the title trimmed and no id, and the row appears at once", async () => {
    const [app, fake] = await onTarget([{ goalId: "goal_old" }]);
    app.openGoalDialog();
    app.goalTitle = "  Can the limiter be bypassed?  ";
    fake.onCreateGoal = (_baseUrl, targetId, draft) =>
      ok(
        goalView({
          goalId: "goal_new",
          targetId,
          title: draft.title,
        }),
      );

    await app.createGoal();

    const sent = fake.calls.find((call) => call.method === "createGoal");
    expect(sent?.args[1]).toBe("acme-corp");
    // The split button's main action: the copy comes from the target's goal defaults.
    expect(sent?.args[2]).toEqual({
      title: "Can the limiter be bypassed?",
      settingsFrom: "defaults",
      // Ticked unless the operator unticks it; no criterion is sent when none was typed.
      endsOnFinding: true,
    });
    expect(app.goalDialogOpen).toBe(false);
    expect(app.goals.map((goal) => goal.goalId)).toEqual([
      "goal_new",
      "goal_old",
    ]);
    expect(app.goalCount).toBe(2);
  });

  test("an empty title asks the server nothing and keeps the dialog open", async () => {
    const [app, fake] = await onTarget();
    app.openGoalDialog();
    app.goalTitle = "   ";
    await app.createGoal();
    expect(fake.countOf("createGoal")).toBe(0);
    expect(app.goalDialogOpen).toBe(true);
    expect(app.goalCreateDetail).toContain("title");
  });

  test("a refused create keeps what was typed and says why", async () => {
    const [app, fake] = await onTarget();
    app.openGoalDialog();
    app.goalTitle = "Something";
    fake.onCreateGoal = () =>
      refused(
        new TargetUnavailable({
          reason: "schema_unavailable",
          targetId: "acme-corp",
          detail: "the schema did not migrate",
        }),
      );
    await app.createGoal();
    expect(app.goalDialogOpen).toBe(true);
    expect(app.goalTitle).toBe("Something");
    expect(app.goalCreateDetail).toBe("the schema did not migrate");
    expect(app.goalCreating).toBe(false);
  });

  test("ending a goal sends the operator's choice and replaces the row", async () => {
    const [app, fake] = await onTarget([{ goalId: "goal_a" }]);
    app.openGoal("goal_a");
    await settle();
    app.openGoalEnd();
    app.goalEndStatus = "ended";
    app.goalEndReason = "  out of scope ";
    await app.endGoal();

    const sent = fake.calls.find((call) => call.method === "endGoal");
    expect(sent?.args.slice(1, 3)).toEqual(["acme-corp", "goal_a"]);
    expect(sent?.args[3]).toEqual({
      status: "ended",
      reason: "out of scope",
    });
    expect(app.openGoalView?.status).toBe("ended");
    expect(app.openGoalView?.endedBy).toBe("operator");
    expect(app.goalEndOpen).toBe(false);
    expect(app.goalEnding).toBe(false);
  });

  test("a goal already ended elsewhere shows the ending that stands", async () => {
    const [app, fake] = await onTarget([{ goalId: "goal_a" }]);
    app.openGoal("goal_a");
    await settle();
    app.openGoalEnd();
    fake.onEndGoal = () =>
      refused(
        new GoalRefused({
          reason: "already_ended",
          goalId: "goal_a",
          detail: "goal goal_a is already met, ended by operator",
        }),
      );
    // What the re-read finds: the other tab's ending.
    fake.onGoal = (_baseUrl, targetId, goalId) =>
      ok(
        goalView({
          targetId,
          goalId,
          status: "completed_met",
          endedAt: AT + 5,
          endedBy: "operator",
          endReason: "done in the other tab",
        }),
      );
    await app.endGoal();

    expect(app.goalEndDetail).toBe(
      "goal goal_a is already met, ended by operator",
    );
    expect(app.goalEndOpen).toBe(false);
    expect(app.openGoalView?.status).toBe("completed_met");
    expect(app.openGoalView?.endReason).toBe("done in the other tab");
  });

  test("an expired session while ending signs out", async () => {
    const [app, fake] = await onTarget([{ goalId: "goal_a" }]);
    app.openGoal("goal_a");
    await settle();
    app.openGoalEnd();
    fake.onEndGoal = () => refused(new Unauthenticated({ reason: "expired" }));
    await app.endGoal();
    expect(app.screen).toBe("connect");
    expect(app.goals).toEqual([]);
  });

  test("the state picker's open target has goals to show and asks the server for none", async () => {
    const { app, fake } = open();
    app.reset();
    app.previewTarget("acme-corp");
    // Not "reading": a scenario has no server, so nothing would ever answer.
    expect(app.goalsState).toBe("ready");
    expect(app.goalsTargetId).toBe("acme-corp");
    expect(app.goals).toHaveLength(2);
    expect(app.goals.every((goal) => goal.targetId === "acme-corp")).toBe(true);
    // Agrees with the sidebar's number and with the counts the same scenario declares.
    expect(app.goalCount).toBe(2);
    expect(app.counts?.goals).toBe(2);
    expect(fake.countOf("goals")).toBe(0);
  });

  test("creating a goal refreshes the header's counts", async () => {
    const [app, fake] = await onTarget([]);
    let events = 0;
    fake.onTarget = (_baseUrl, id) => {
      const view = targetView(targetSummary({ id, name: id }), { events });
      return ok(view);
    };
    await app.refreshTarget("acme-corp");
    expect(app.counts?.events).toBe(0);

    app.openGoalDialog();
    app.goalTitle = "A new objective";
    // The server has recorded `goal.added` by the time it answers the create.
    events = 1;
    await app.createGoal();
    await settle();

    expect(app.counts?.events).toBe(1);
    expect(app.goals).toHaveLength(1);
  });

  test("ending a goal refreshes the header's counts", async () => {
    const [app, fake] = await onTarget([{ goalId: "goal_a" }]);
    let events = 0;
    fake.onTarget = (_baseUrl, id) =>
      ok(targetView(targetSummary({ id, name: id }), { events }));
    await app.refreshTarget("acme-corp");
    app.openGoal("goal_a");
    await settle();
    app.openGoalEnd();
    events = 2;
    await app.endGoal();
    await settle();
    expect(app.counts?.events).toBe(2);
  });

  test("choosing Goals again from inside a goal returns to the list", async () => {
    const [app] = await onTarget([{ goalId: "goal_a" }]);
    app.openGoal("goal_a");
    expect(app.openGoalId).toBe("goal_a");
    app.closeGoal();
    expect(app.openGoalId).toBe("");
  });
});

/* ── The goal briefing panel ─────────────────────────────────────────────────── */

/**
 * The planner's input for the open goal, as the panel's state rather than as text.
 *
 * What is pinned here is the app's half: that opening a goal reads the briefing and
 * leaving it clears the panel, that an over-the-ceiling refusal keeps both numbers and
 * no briefing, that a refusal carrying no figures has none invented for it, and that an
 * answer for a goal the operator has left is dropped.
 *
 * **These drive `FakeServer`, which implements `ServerClient` directly, so none of them
 * exercises `client.ts`.** Whether a `409 GoalBriefingRefused` is classified as a
 * refusal at all is that module's judgement and is covered in `clientRefusals.test.ts`
 * against a stubbed `fetch`. The two halves are separate on purpose: it was the gap
 * between them that let the panel report a connectivity failure for a typed 409 while
 * the block below passed.
 */
describe("the goal briefing", () => {
  /** Signs in, opens a target holding one goal, and opens that goal. */
  const onGoal = async (): Promise<[App, FakeServer]> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onHarnesses = () => ok([harnessInstance()]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();
    return [app, fake];
  };

  test("opening a goal reads its briefing, and leaving it puts the panel back", async () => {
    const [app, fake] = await onGoal();

    expect(app.goalBriefingState).toBe("ready");
    expect(app.goalBriefingGoalId).toBe("goal_1");
    expect(app.goalBriefing?.rendered).toContain("# Planner briefing");
    expect(app.goalBriefing?.sizeChars).toBe(app.goalBriefing?.rendered.length);
    expect(app.goalBriefing?.maxChars).toBe(320_000);
    expect(app.goalBriefing?.observationCount).toBe(0);
    expect(
      fake.calls.find((call) => call.method === "goalBriefing")?.args,
    ).toEqual([expect.any(String), "acme-corp", "goal_1"]);

    app.closeGoal();
    expect(app.goalBriefing).toBeUndefined();
    expect(app.goalBriefingGoalId).toBe("");
    expect(app.goalBriefingState).toBe("idle");
  });

  test("a round that closes, withdraws or orders intents has the open briefing read again (round intentorder)", async () => {
    const [, fake] = await onGoal();
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    await settle();
    for (const [at, kind] of ["intent.chain", "plan.order.set"].entries()) {
      const before = fake.countOf("goalBriefing");
      fake.watch.send(
        liveItem({
          id: `record:evt-${kind}`,
          kind,
          goalId: "goal_1",
          sequence: 2 + at,
        }),
      );
      await settle();
      expect(`${kind} ${String(fake.countOf("goalBriefing") - before)}`).toBe(
        `${kind} 1`,
      );
    }
  });

  test("over the ceiling keeps both numbers and no briefing at all", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    fake.onGoalBriefing = () =>
      refused(
        new GoalBriefingRefused({
          reason: "too_large",
          goalId: "goal_1",
          sizeChars: 400_000,
          maxChars: 320_000,
          detail: "This goal's briefing renders to 400000 characters.",
        }),
      );
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();

    expect(app.goalBriefingState).toBe("failed");
    // The two figures are kept as numbers so the panel names them without parsing prose.
    expect(app.goalBriefingSize).toBe(400_000);
    expect(app.goalBriefingCeiling).toBe(320_000);
    expect(app.goalBriefingDetail).toContain("400000");
    // Nothing is shown in place of the briefing: there is no shorter version of it.
    expect(app.goalBriefing).toBeUndefined();
  });

  test("a failed read says so without numbers it was not given", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    fake.onGoalBriefing = () =>
      refused(
        new GoalNotFound({
          targetId: "acme-corp",
          goalId: "goal_1",
          detail: "no goal 'goal_1' is recorded in this target",
        }),
      );
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();

    expect(app.goalBriefingState).toBe("failed");
    expect(app.goalBriefingDetail).toContain("no goal 'goal_1'");
    // Not every refusal carries figures, and the panel must not invent them.
    expect(app.goalBriefingSize).toBeUndefined();
    expect(app.goalBriefingCeiling).toBeUndefined();
  });

  test("an answer for a goal the operator has left is dropped", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({
        goals: [
          goalView({ targetId, goalId: "goal_1" }),
          goalView({ targetId, goalId: "goal_2" }),
        ],
      });
    fake.onGoalBriefing = (_baseUrl, targetId, goalId) =>
      ok(
        goalBriefingView({
          targetId,
          goalId,
          rendered: `# Planner briefing for ${goalId}`,
        }),
      );
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    const release = fake.hold("goalBriefing");
    app.openGoal("goal_1");
    app.openGoal("goal_2");
    release();
    await settle();

    expect(app.goalBriefing?.goalId).toBe("goal_2");
    expect(app.goalBriefing?.rendered).toContain("goal_2");
  });
});

describe("planning a goal", () => {
  /** Signs in, opens a target holding one active goal, and opens that goal. */
  const onGoal = async (
    arrange: (fake: FakeServer) => void = () => {},
  ): Promise<[App, FakeServer]> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onHarnesses = () => ok([harnessInstance()]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    arrange(fake);
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();
    return [app, fake];
  };

  test("opening a goal reads its rounds and what the process is driving", async () => {
    const [app, fake] = await onGoal((fake) => {
      fake.onGoalRounds = (_baseUrl, targetId, goalId) =>
        ok({ rounds: [planRoundView({ targetId, goalId })] });
    });

    expect(app.planRoundsState).toBe("ready");
    expect(app.planRoundsGoalId).toBe("goal_1");
    // The newest row is what the screen reports: "the round's disposition once recorded"
    // is a statement about the last one.
    expect(app.latestPlanRound?.disposition).toBe("actionable");
    expect(app.latestPlanRound?.dispositionRationale).toContain("no work out");
    expect(app.latestPlanRound?.intentsAdded).toBe(2);
    // Both reads happen, because the rows and what this process is driving are different
    // questions and only the second can disable the control.
    expect(fake.calls.map((call) => call.method)).toContain("goalRounds");
    expect(fake.calls.map((call) => call.method)).toContain("rounds");

    app.closeGoal();
    expect(app.planRounds).toEqual([]);
    expect(app.planRoundsGoalId).toBe("");
    expect(app.planRoundsState).toBe("idle");
  });

  test("a round in flight is the process's answer, not a row saying running", async () => {
    // The distinction the control turns on. The row says `running` and nothing is driving
    // it — a process that died leaves exactly this — so the operator is not told to wait
    // for a round that will never finish.
    const [stale] = await onGoal((fake) => {
      fake.onGoalRounds = (_baseUrl, targetId, goalId) =>
        ok({
          rounds: [
            planRoundView({
              targetId,
              goalId,
              status: "running",
              disposition: null,
              dispositionRationale: null,
              endedAt: null,
            }),
          ],
        });
      fake.onRounds = () => ok([]);
    });
    expect(stale.latestPlanRound?.status).toBe("running");
    expect(stale.openGoalRunningRound).toBeUndefined();

    const [live] = await onGoal((fake) => {
      fake.onRounds = () => ok([runningRound({ goalId: "goal_1" })]);
    });
    expect(live.openGoalRunningRound?.roundId).toBe("rnd_1");
  });

  test("Plan next sends no payload and re-reads both lists", async () => {
    const [app, fake] = await onGoal();
    fake.calls.length = 0;

    await app.plan();
    await settle();

    const planned = fake.calls.find((call) => call.method === "plan");
    // Target and goal, and nothing else: no harness, no model, no directory.
    expect(planned?.args).toEqual([expect.any(String), "acme-corp", "goal_1"]);
    expect(app.planDetail).toBe("");
    expect(app.planStarting).toBe(false);
    const after = fake.calls.map((call) => call.method);
    expect(after).toContain("goalRounds");
    expect(after).toContain("rounds");
  });

  test("the started round is on screen before the re-reads land", async () => {
    // The claim the comment on `plan()` makes, and the one the control depends on: the
    // button is disabled on what this *process* is driving, so waiting for a read to say so
    // would leave it pressable for a round that has already started. Held reads are what
    // make "before" observable at all.
    const [app, fake] = await onGoal((fake) => {
      fake.onPlan = (_baseUrl, targetId, goalId) =>
        ok(planRoundStarted({ targetId, goalId, roundId: "rnd_new" }));
    });
    const releaseRounds = fake.hold("goalRounds");
    const releaseRunning = fake.hold("rounds");

    const pending = app.plan();
    await pending;

    // Both halves, with neither read answered yet.
    expect(app.latestPlanRound?.roundId).toBe("rnd_new");
    expect(app.latestPlanRound?.status).toBe("running");
    // Nothing invented: a round that has just started has concluded nothing and written
    // nothing.
    expect(app.latestPlanRound?.disposition).toBeNull();
    expect(app.latestPlanRound?.dispositionRationale).toBeNull();
    expect(app.latestPlanRound?.intentsAdded).toBe(0);
    expect(app.latestPlanRound?.endedAt).toBeNull();
    // And the control is already in its in-flight state.
    expect(app.openGoalRunningRound?.roundId).toBe("rnd_new");

    releaseRounds();
    releaseRunning();
    await settle();
    // The server's own answer replaces it rather than being appended beside it.
    expect(
      app.planRounds.filter((round) => round.roundId === "rnd_new"),
    ).toHaveLength(0);
  });

  test("a round started on a goal the operator has since left is not placed", async () => {
    const [app, fake] = await onGoal((fake) => {
      fake.onPlan = (_baseUrl, targetId) =>
        ok(planRoundStarted({ targetId, goalId: "goal_1" }));
    });
    const release = fake.hold("plan");
    const pending = app.plan();
    app.closeGoal();
    release();
    await pending;
    await settle();

    expect(app.planRounds).toEqual([]);
  });

  test("a refusal is the server's sentence, and the world is re-read", async () => {
    const [app, fake] = await onGoal();
    fake.onPlan = () =>
      refused(
        new PlanRefused({
          reason: "goal_busy",
          detail:
            "round rnd_9 is already planning goal goal_1 (target 'acme-corp'). One planner round works a goal at a time.",
        }),
      );
    fake.calls.length = 0;

    await app.plan();
    await settle();

    // Shown as written — the sentence names the round holding the goal, which is the one
    // thing an operator needs — and **not** reported as "no server answered".
    expect(app.planDetail).toContain("rnd_9 is already planning");
    expect(app.planRefusalSize).toBeUndefined();
    // A refusal can mean the world moved, so both are read again.
    const after = fake.calls.map((call) => call.method);
    expect(after).toContain("rounds");
    expect(after).toContain("goal");
  });

  test("a briefing over the ceiling keeps both numbers and says nothing was started", async () => {
    const [app, fake] = await onGoal();
    fake.onPlan = () =>
      refused(
        new GoalBriefingRefused({
          reason: "too_large",
          goalId: "goal_1",
          sizeChars: 400_000,
          maxChars: 320_000,
          detail:
            "This goal's briefing renders to 400000 characters, over the 320000-character ceiling, so no planner round was opened and nothing was started.",
        }),
      );

    await app.plan();
    await settle();

    // The same refusal the briefing panel renders, with the same two numbers kept as
    // numbers so the control can name them without parsing prose.
    expect(app.planRefusalSize).toBe(400_000);
    expect(app.planRefusalCeiling).toBe(320_000);
    expect(app.planDetail).toContain("nothing was started");
  });

  test("a server that does not answer is said to be unreachable, not a refusal", async () => {
    const [app, fake] = await onGoal();
    fake.onPlan = () => unreachable("Unable to connect");

    await app.plan();
    await settle();

    expect(app.planDetail).toBe("No server answered at this address.");
    expect(app.planRefusalSize).toBeUndefined();
  });

  test("a round record on the live stream re-reads the rounds, and nothing else does", async () => {
    const [, fake] = await onGoal();
    // History replays on opening a target, so nothing in it may cause a request per item.
    fake.watch.send(liveOpened({ from: 0, latest: 3 }));
    fake.watch.send(
      liveItem({ id: "record:r0", sequence: 1, kind: "plan.round.started" }),
    );
    await settle();
    const replayed = fake.countOf("goalRounds");
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));

    // Not a round record: `intentsAdded` moves only when the round writes, and a round's
    // own two records are the siblings of that write.
    fake.watch.send(
      liveItem({ id: "record:r1", sequence: 2, kind: "observation.recorded" }),
    );
    await settle();
    expect(fake.countOf("goalRounds")).toBe(replayed);

    const before = fake.countOf("rounds");
    fake.watch.send(
      liveItem({ id: "record:r2", sequence: 3, kind: "plan.round.settled" }),
    );
    await settle();
    expect(fake.countOf("goalRounds")).toBe(replayed + 1);
    // And what the process is driving, because the settled record is what takes the round
    // out of the supervisor's map — a panel that refreshed only the rows would keep saying
    // a round was in flight after it had finished.
    expect(fake.countOf("rounds")).toBe(before + 1);
  });

  /* ── The planner chat ─────────────────────────────────────────────────────── */

  test("stopping a round settles its row and takes it out of what this process drives", async () => {
    const [app, fake] = await onGoal((fake) => {
      fake.onGoalRounds = (_baseUrl, targetId, goalId) =>
        ok({
          rounds: [
            planRoundView({
              targetId,
              goalId,
              roundId: "rnd_1",
              status: "running",
              disposition: null,
              dispositionRationale: null,
              endedAt: null,
            }),
          ],
        });
      fake.onRounds = () => ok([runningRound({ roundId: "rnd_1" })]);
    });
    expect(app.openGoalRunningRound?.roundId).toBe("rnd_1");

    await app.stopRound("rnd_1");

    // The settled row is placed at once, so the separator changes on the same tick the
    // control disappears rather than after the re-read.
    expect(app.planRounds[0]?.status).toBe("interrupted");
    expect(
      app.runningRounds.filter((round) => round.roundId === "rnd_1"),
    ).toEqual([]);
    expect(app.roundStopDetail).toBe("");
    expect(fake.calls.map((call) => call.method)).toContain("stopRound");
  });

  test("stopping a round nothing is driving says so, and re-reads both halves", async () => {
    const [app, fake] = await onGoal();
    fake.onStopRound = () =>
      refused(
        new PlanRefused({
          reason: "unknown_round",
          detail: "no round 'rnd_1' is running in this process",
        }),
      );
    const rows = fake.countOf("goalRounds");
    const driving = fake.countOf("rounds");

    await app.stopRound("rnd_1");
    await settle();

    // The server's sentence, not "No server answered": a round that settled on its own
    // while the page was open is an answer an operator can act on.
    expect(app.roundStopDetail).toContain("running in this process");
    expect(fake.countOf("goalRounds")).toBe(rows + 1);
    expect(fake.countOf("rounds")).toBe(driving + 1);
  });
});

describe("a round trip that outlives the view it started in", () => {
  /** Two targets with distinguishable counts, open on alpha, signed in. */
  const onAlpha = async (): Promise<{ app: App; fake: FakeServer }> => {
    const { app, fake } = open();
    fake.onTargets = () =>
      ok([targetSummary({ id: "alpha" }), targetSummary({ id: "beta" })]);
    fake.onTarget = (_baseUrl, id) =>
      ok(
        targetView(targetSummary({ id, name: id }), {
          goals: id === "alpha" ? 1 : 99,
        }),
      );
    fake.onStartRun = () =>
      ok(runStarted({ targetId: "alpha", attemptId: "alpha-run" }));

    await signIn(app);
    app.openTarget("alpha");
    await settle();
    expect(app.viewTargetId).toBe("alpha");
    return { app, fake };
  };

  /**
   * The operator is on beta and alpha's run is live on the server. Beta is what the
   * screen must be about, in every field the composer reads.
   */
  const expectTheViewIsBetas = (app: App, fake: FakeServer, asked: number) => {
    expect(app.viewTargetId).toBe("beta");
    expect(app.selectedId).toBe("beta");
    expect(app.counts?.goals).toBe(99);
    // Not asked for at all: a refresh of a target that is off screen has nothing to
    // refresh, so it does not spend a request whose answer it would only discard.
    expect(fake.countOf("target")).toBe(asked);
  };

  test("a start that lands late leaves the view where the operator put it", async () => {
    const { app, fake } = await onAlpha();

    const release = fake.hold("startRun");
    app.runIntentId = "intent-1";
    const starting = app.startRun();
    // The round trip is open; the operator clicks beta in the rail.
    app.openTarget("beta");
    await settle();
    expect(app.viewTargetId).toBe("beta");
    const asked = fake.countOf("target");

    release();
    await starting;
    await settle();

    expectTheViewIsBetas(app, fake, asked);
  });
});

/* ── Reading a transcript ─────────────────────────────────────────────────────── */

describe("reading a transcript", () => {
  const afterReading = async (
    source: "harness" | "pending" | "forgotten" | "none",
  ): Promise<{ app: App; fake: FakeServer }> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onAttemptNarration = () =>
      ok(attemptNarration({ attemptId: "attempt-7", source }));

    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    await app.loadTranscript("acme-corp", "attempt-7");
    return { app, fake };
  };

  /**
   * Neither "gone" nor "could not ask" is an error: both are successful answers, and each
   * keeps its own source so the panel can tell them apart. `transcriptDetail` is for a
   * silent server only.
   */
  test.each(["pending", "forgotten", "none"] as const)(
    "a transcript that reads as %s is an answer, not an error",
    async (source) => {
      const { app } = await afterReading(source);
      expect(app.transcript?.source).toBe(source);
      expect(app.transcriptDetail).toBe("");
      expect(app.transcriptLoading).toBe(false);
    },
  );

  test("a server that does not answer is reported as unreachable", async () => {
    const { app, fake } = open();
    fake.onAttemptNarration = () => unreachable("Failed to fetch");
    await signIn(app);
    await app.loadTranscript("acme-corp", "attempt-7");

    expect(app.transcript).toBeUndefined();
    expect(app.transcriptDetail).toBe("No server answered at this address.");
  });
});

/* ── Deep links ──────────────────────────────────────────────── */

/**
 * The half of a deep link `App` owns: a place it cannot read, held across the Connect
 * screen and released at the one moment it can be opened.
 *
 * It is held as text because the grammar that reads a path imports `App` itself
 * (`lib/place.ts`), and a runtime cycle between the state and its own grammar is not worth
 * a typed field — see {@link App.requestedPath}. So `App` knows *when* a held link can be
 * opened and nothing about *what* it says, and these tests assert exactly that much: held,
 * released once by either way in, dropped for a target this server does not have, cleared
 * either way. Where a link lands is the route's half, and `deepLink.test.ts` puts the two
 * together the way the route does.
 */
describe("deep links", () => {
  test("a place is held across Connect and released once there is a session", async () => {
    const { app, fake } = open();
    fake.onTargets = () =>
      ok([
        targetSummary({ id: "acme-corp" }),
        targetSummary({ id: "scratch" }),
      ]);

    // Arrives before there is a session, which is the case that matters.
    app.requestPlace("scratch", "/t/scratch/assets/scope");
    expect(app.screen).toBe("connect");
    expect(app.replayPath).toBe("");

    await signIn(app);
    await settle();

    expect(app.replayPath).toBe("/t/scratch/assets/scope");
    expect(app.requestedTargetId).toBe("");
    expect(app.requestedPath).toBe("");
    /*
     * Nothing has been opened here, not even the target. A path names a whole place and
     * only the route can read one, so opening the target eagerly would land the operator
     * on Goals and then move them — two screens for one link. The target waits with the
     * rest of it.
     */
    expect(app.screen).toBe("welcome");
    expect(app.viewTargetId).toBe("");
    expect(fake.countOf("target")).toBe(0);
  });

  test("a place held through a reload is released by the resume", async () => {
    // The second way in. A link should land in the same place whether the session was
    // opened by hand or resumed, and the browser session registry is in memory — so the
    // morning after a server restart is the common case, not the odd one.
    const { app, fake } = open();
    fake.stored = "token-from-a-reload";
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);

    app.requestPlace("acme-corp", "/t/acme-corp/findings");
    await app.restore();
    await settle();

    expect(app.replayPath).toBe("/t/acme-corp/findings");
  });

  /**
   * Dropped here and not retried. The list is already on screen and is the honest answer
   * to "that target is not on this server"; re-asking on every refresh would be the link
   * following the operator around.
   *
   * The check is `App`'s because the registry is, and it is the one question about a held
   * path that `App` can answer without reading it. Design D5's sentence goes with it: the
   * operator asked for something specific by following a link and waited behind Connect for
   * it, so being put on a list with nothing said is the one outcome S5 rules out.
   */
  test("a link to a target this server does not have is dropped on the list, with a reason", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);

    app.requestPlace(
      "a-target-from-another-server",
      "/t/a-target-from-another-server/goals/goal_1",
    );
    await signIn(app);

    expect(app.screen).toBe("welcome");
    expect(app.viewTargetId).toBe("");
    expect(app.replayPath).toBe("");
    // Cleared, so the next way in does not try it again.
    expect(app.requestedTargetId).toBe("");
    expect(app.requestedPath).toBe("");
    expect(fake.countOf("target")).toBe(0);
    expect(app.arrivalNote).toContain(
      'This server has no target called "a-target-from-another-server"',
    );
  });

  test("and a held place that does resolve leaves no note behind", async () => {
    // The note is for the arrival that failed. A link that lands says nothing, because
    // landing is what a link is supposed to do.
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);

    app.requestPlace("acme-corp", "/t/acme-corp/findings");
    await signIn(app);

    expect(app.replayPath).toBe("/t/acme-corp/findings");
    expect(app.arrivalNote).toBe("");
  });

  /*
   * `confirmOpenGoal` is the half of design D5 that has to ask the server, so it is also
   * the half that can be wrong about what the answer meant. "That goal no longer exists" is
   * not a sentence to say on a guess — it sends the operator looking for a goal that is
   * perfectly fine — so only the server's own `GoalNotFound` produces it.
   */
  test("a goal the server refuses by id falls back to the goal list", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = () => ok({ goals: [goalView({ goalId: "goal_1" })] });
    fake.onGoal = (_url, targetId, goalId) =>
      refused(
        new GoalNotFound({
          targetId,
          goalId,
          detail: `no goal '${goalId}' is recorded in this target`,
        }),
      );
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_9");
    await app.confirmOpenGoal("goal_9");

    expect(app.openGoalId).toBe("");
    expect(app.arrivalNote).toContain('no goal under the id "goal_9"');
  });

  test("an unreachable server says nothing about whether the goal exists", async () => {
    // The failure that looks identical from the goal page: no row, nothing read. The link
    // may be perfectly good and the server merely away, so the goal stays open and the
    // reads' own failure states are what the operator sees.
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = () => ok({ goals: [] });
    fake.onGoal = () => unreachable("no server answered");
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_9");
    await app.confirmOpenGoal("goal_9");

    expect(app.openGoalId).toBe("goal_9");
    expect(app.arrivalNote).toBe("");
  });

  test("a goal on a target that has gone says so about the target, once", async () => {
    // Both halves of the path are dead and the operator gets one sentence, not two: the
    // target is the outer fact, and a goal list for a target that is not there is not a
    // page to put anybody on.
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoal = (_url, targetId) =>
      refused(
        new TargetNotFound({
          reason: "unknown_target",
          targetId,
          detail: `no target '${targetId}' is registered`,
        }),
      );
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_9");
    await app.confirmOpenGoal("goal_9");

    expect(app.screen).toBe("welcome");
    expect(app.arrivalNote).toContain(
      'This server has no target called "acme-corp"',
    );
  });

  test("a released place is taken once", async () => {
    // The route reads it from an effect, and an effect re-runs. A path that stayed put
    // would replay the link again later and pull the operator back to a page they had
    // left.
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);

    app.requestPlace("acme-corp", "/t/acme-corp");
    await signIn(app);

    expect(app.takeReplayPath()).toBe("/t/acme-corp");
    expect(app.takeReplayPath()).toBe("");
    expect(app.replayPath).toBe("");
  });

  test("a scenario reset drops a held place", () => {
    // `reset()` is the picker's way back to a fresh load, and a link the last visit was
    // holding would otherwise fire during the next one.
    const { app } = open();
    app.requestPlace("acme-corp", "/t/acme-corp/assets/scope");
    app.reset();
    expect(app.requestedTargetId).toBe("");
    expect(app.requestedPath).toBe("");
    expect(app.replayPath).toBe("");
  });
});

/* ── Losing the session, and losing the server ───────────────────────────────── */

describe("a session that goes while the app is up", () => {
  test("an unauthenticated rail refresh signs out as expired", async () => {
    const { app, fake } = open();
    await signIn(app);
    expect(app.screen).toBe("welcome");

    fake.onTargets = () => refused(new Unauthenticated({ reason: "expired" }));
    await app.loadTargets();

    expect(app.screen).toBe("connect");
    expect(app.connectError).toBe("expired");
    expect(app.targets).toEqual([]);
    expect(fake.token).toBeUndefined();
  });

  /**
   * Losing contact is the other thing, and the rail must not be emptied for it: the
   * banner's claim is "what you see below is the last known state", which is only true
   * if the last known state is still there.
   */
  test("losing contact keeps the rail and raises the banner", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    await signIn(app);

    fake.onTargets = () => unreachable("Failed to fetch");
    await app.loadTargets();

    expect(app.screen).toBe("welcome");
    expect(app.reconnecting).toBe(true);
    expect(app.bannerDismissed).toBe(false);
    expect(app.targets.map((target) => target.id)).toEqual(["acme-corp"]);
  });
});

/* ── The live transcript ─────────────────────────────────────────────────────── */

/**
 * Watching a run, as the state machine sees it.
 *
 * The double delivers nothing on its own — see {@link FakeServer.watchLive} — so every
 * frame below is one a test chose to send. That is the only way to state the day's two
 * claims as tests rather than as hopes: items appear in the order they arrive and are not
 * re-sorted, and an item already shown is never shown again.
 *
 * Nothing here renders a component. `LiveTranscript.svelte` reads exactly the fields
 * asserted below, and the division is the one this file's header records.
 */
describe("the live transcript", () => {
  /** Signed in with one target, opened, with a live connection waiting to be driven. */
  const watching = async (): Promise<{ app: App; fake: FakeServer }> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    return { app, fake };
  };

  test("opening a target opens one connection, for that target", async () => {
    const { app, fake } = await watching();
    expect(fake.watches).toHaveLength(1);
    expect(fake.watch.targetId).toBe("acme-corp");
    expect(app.liveTargetId).toBe("acme-corp");
    expect(app.liveWatching).toBe(true);
    // An empty view reconstructs the committed record from the beginning.
    expect(fake.watch.cursor).toBe(0);
  });

  test("the record arrives in the order it was sent, and is not re-sorted", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveOpened({ from: 0, latest: 3 }));
    // Deliberately descending timestamps against ascending sequences. Sorting by `at` is
    // the obvious wrong thing to do here — two items can share a millisecond and a run's
    // timestamps come from three different clocks — so the store's order has to be the
    // arrival order and nothing else.
    fake.watch.send(
      liveItem({
        id: "record:e1",
        sequence: 1,
        at: AT + 300,
        kind: "run.started",
      }),
    );
    fake.watch.send(
      liveItem({
        id: "record:e2",
        sequence: 2,
        at: AT + 200,
        kind: "tool.result",
      }),
    );
    fake.watch.send(
      liveItem({
        id: "record:e3",
        sequence: 3,
        at: AT + 100,
        kind: "observation.recorded",
      }),
    );
    expect(app.liveItems.map((item) => item.sequence)).toEqual([1, 2, 3]);
    expect(app.liveItems.map((item) => item.kind)).toEqual([
      "run.started",
      "tool.result",
      "observation.recorded",
    ]);
  });

  test("every render kind the day asks for survives to the screen's fields", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveOpened());
    fake.watch.send(liveItem({ id: "r1", sequence: 1, kind: "run.started" }));
    fake.watch.send(
      liveActivity({
        id: "a1",
        kind: "tool.call",
        tool: "bash",
        input: '{"command":"curl -s http://127.0.0.1:41317/login"}',
      }),
    );
    fake.watch.send(
      liveActivity({
        id: "a2",
        kind: "tool.result",
        tool: "bash",
        input: null,
        output: "HTTP/1.1 429 Too Many Requests",
        outcome: "ok",
      }),
    );
    fake.watch.send(
      liveActivity({
        id: "a3",
        kind: "action.denied",
        headline: "Denied",
        body: "host 'out-of-scope.test' is not in scope",
        tool: "bash",
        outcome: "denied",
      }),
    );
    fake.watch.send(
      liveItem({
        id: "r2",
        sequence: 2,
        kind: "observation.recorded",
        outcome: "negative",
      }),
    );

    const byKind = new Map(app.liveItems.map((item) => [item.kind, item]));
    // A tool call shows its arguments; its result shows its output. Both are the harness's
    // own and neither is invented here.
    expect(byKind.get("tool.call")?.input).toContain("curl");
    expect(byKind.get("tool.result")?.output).toContain("429");
    // A kind this build no longer sends (the policy gate's `action.denied`, removed
    // 2026-11-06) still arrives with its own words: a client tolerates kinds it does not know.
    expect(byKind.get("action.denied")?.outcome).toBe("denied");
    expect(byKind.get("action.denied")?.body).toContain("out-of-scope.test");
    // A recorded observation reads as recorded, and a negative result is still a result.
    expect(byKind.get("observation.recorded")?.outcome).toBe("negative");
    // And the two channels stay told apart: only the record carries a position.
    expect(byKind.get("run.started")?.sequence).toBe(1);
    expect(byKind.get("tool.call")?.sequence).toBeNull();
  });

  test("an item delivered twice is shown once", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    fake.watch.send(liveActivity({ id: "activity:9" }));
    fake.watch.send(liveActivity({ id: "activity:9" }));
    expect(app.liveItems.map((item) => item.id)).toEqual([
      "record:e1",
      "activity:9",
    ]);
  });

  test("the cursor follows the record forward, and never back", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveItem({ id: "record:e4", sequence: 4 }));
    expect(app.liveCursor).toBe(4);
    // An activity item carries no position, so it cannot move the cursor.
    fake.watch.send(liveActivity({ id: "activity:1" }));
    expect(app.liveCursor).toBe(4);
    // Nor can a frame about somewhere this tab has already been. A cursor that went
    // backwards would mean "somewhere I have been" rather than "everything up to here".
    fake.watch.send(liveCursor({ sequence: 2, caughtUp: true }));
    expect(app.liveCursor).toBe(4);
    fake.watch.send(liveCursor({ sequence: 6, caughtUp: true }));
    expect(app.liveCursor).toBe(6);
  });

  test("the cursor frame is what says whether the history has finished arriving", async () => {
    const { app, fake } = await watching();
    expect(app.liveCaughtUp).toBe(false);
    fake.watch.send(liveCursor({ sequence: 2, caughtUp: false }));
    expect(app.liveCaughtUp).toBe(false);
    fake.watch.send(liveCursor({ sequence: 3, caughtUp: true }));
    expect(app.liveCaughtUp).toBe(true);
  });

  test("a bounded start is reported rather than swallowed", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveOpened({ from: 900, latest: 1000, skipped: 900 }));
    // The transcript starts part way through this target's record, and a screen that
    // looked complete and was not would be the wrong kind of quiet.
    expect(app.liveSkipped).toBe(900);
    expect(app.liveCursor).toBe(900);
  });

  test("a dropped connection reconnects without discarding committed items", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    fake.watch.close({ _tag: "failed", detail: "Failed to fetch" });
    expect(app.liveWatching).toBe(false);
    expect(app.liveReconnecting).toBe(true);
    expect(app.liveDetail).toContain("cannot be replayed");
    expect(app.liveItems).toHaveLength(1);
  });

  test("a clean end also resumes the durable stream", async () => {
    const { app, fake } = await watching();
    fake.watch.close({ _tag: "ended" });
    expect(app.liveWatching).toBe(false);
    expect(app.liveReconnecting).toBe(true);
  });

  test("reconnect resumes after the committed cursor and deduplicates overlap", async () => {
    const { app, fake, clock } = open();
    fake.onTargets = () => ok([targetSummary()]);
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    fake.watch.send(liveItem({ id: "record:one", sequence: 1 }));
    fake.watch.close({ _tag: "failed", detail: "network" });
    expect(app.liveReconnecting).toBe(true);
    expect(clock.latest.ms).toBe(1_000);
    clock.fire();
    expect(fake.watches).toHaveLength(2);
    expect(fake.watch.cursor).toBe(1);
    fake.watch.send(liveOpened({ from: 1, latest: 2 }));
    fake.watch.send(liveItem({ id: "record:one", sequence: 1 }));
    fake.watch.send(liveItem({ id: "record:two", sequence: 2 }));
    fake.watch.send(liveCursor({ sequence: 2, caughtUp: true }));
    expect(app.liveItems.map((item) => item.id)).toEqual([
      "record:one",
      "record:two",
    ]);
    expect(app.liveCursor).toBe(2);
    expect(app.liveReconnecting).toBe(false);
    expect(app.liveCaughtUp).toBe(true);
  });

  test("a reloaded view reconstructs committed history rather than skipping to a saved cursor", async () => {
    const first = await watching();
    first.fake.watch.send(liveItem({ id: "record:one", sequence: 1 }));
    first.app.stopLive();
    const second = await watching();
    expect(second.fake.watch.cursor).toBe(0);
    second.fake.watch.send(liveItem({ id: "record:one", sequence: 1 }));
    second.fake.watch.send(liveItem({ id: "record:two", sequence: 2 }));
    second.fake.watch.send(liveCursor({ sequence: 2, caughtUp: true }));
    expect(second.app.liveItems.map((item) => item.id)).toEqual([
      "record:one",
      "record:two",
    ]);
  });

  test("target recovery notices retain uncertain as distinct from a definite outcome", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary()]);
    fake.onTarget = () => ok(targetView(targetSummary(), {}));
    await signIn(app);
    fake.onTarget = () =>
      ok({
        ...targetView(targetSummary()),
        recoveries: [
          {
            attemptId: "attempt-unknown",
            intentId: "intent-1",
            goalId: "goal_1",
            status: "uncertain",
            disposition: "uncertain",
            observedStatus: "missing",
            detail: "session unavailable",
            reconciledAt: AT,
          },
          {
            attemptId: "attempt-confirmed",
            intentId: "intent-1",
            goalId: "goal_1",
            status: "succeeded",
            disposition: "settled",
            observedStatus: "succeeded",
            detail: "harness confirmed",
            reconciledAt: AT,
          },
        ],
      });
    app.openTarget("acme-corp");
    await settle();
    expect(app.liveRecoveries.map((recovery) => recovery.status)).toEqual([
      "uncertain",
      "succeeded",
    ]);
    expect(
      fake.calls.filter((call) => call.method === "startRun"),
    ).toHaveLength(0);
  });

  test("switching target cancels a pending reconnect", async () => {
    const { app, fake, clock } = open();
    fake.onTargets = () => ok([targetSummary()]);
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    fake.watch.close({ _tag: "failed", detail: "network" });
    const pending = clock.latest;
    app.openTarget("other-corp");
    await settle();
    expect(pending.cancelled).toBe(true);
    pending.fire();
    expect(fake.watches).toHaveLength(2);
    expect(app.liveTargetId).toBe("other-corp");
  });

  /**
   * An expired session on the live connection signs the tab out.
   *
   * The failure that says so is the contract's own typed `Unauthenticated`, and the client
   * keeps it typed all the way here rather than stringifying it — see `LiveClosed`. This is
   * the test for what happened when it did not: the tab reported "the connection dropped",
   * went on showing a target list it could no longer refresh, and held a dead token while
   * looking signed in.
   */
  test("an expired session on the live connection signs out as expired", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    fake.watch.close({ _tag: "unauthenticated" });

    expect(app.screen).toBe("connect");
    expect(app.connectError).toBe("expired");
    expect(fake.token).toBeUndefined();
    // Not left as a connection-trouble message: the operator is being asked to sign in
    // again, which is a different thing from being told the socket went.
    expect(app.liveDetail).toBe("");
    expect(app.liveWatching).toBe(false);
    expect(app.liveItems).toEqual([]);
    expect(app.liveTargetId).toBe("");
  });

  /**
   * A connection this tab stopped reports nothing, and navigating is not news.
   *
   * The client sets its own stopped flag before interrupting the fiber, so `onClosed` is
   * never called for a connection the caller closed — which is what keeps "the operator
   * opened another target" from putting up a connection-lost alert or, worse, a sign-out.
   *
   * It also bounds the guard-order fix above: an expired session can only be reported by the
   * connection that is *current*, because a replaced one is already stopped. The
   * unauthenticated case is still handled before the target check, because the ordering is
   * free and the alternative — a tab that keeps a dead token because the news arrived a beat
   * after a navigation — is the failure that is expensive to find.
   */
  test("a connection this tab stopped reports nothing at all", async () => {
    const { app, fake } = await watching();
    const leaving = fake.watch;
    app.openTarget("other-corp");
    await settle();
    expect(leaving.stopped()).toBe(true);

    leaving.close({ _tag: "unauthenticated" });
    leaving.close({ _tag: "failed", detail: "Failed to fetch" });
    expect(app.screen).toBe("target");
    expect(app.connectError).toBe("none");
    expect(app.liveDetail).toBe("");
    // The new connection is the one that would report it, and it is still up.
    expect(app.liveWatching).toBe(true);
    expect(app.liveTargetId).toBe("other-corp");
  });

  test("the connection opened after a switch is the one that reports an expired session", async () => {
    const { app, fake } = await watching();
    app.openTarget("other-corp");
    await settle();
    fake.watch.close({ _tag: "unauthenticated" });
    expect(app.screen).toBe("connect");
    expect(app.connectError).toBe("expired");
    expect(fake.watches.every((watch) => watch.stopped())).toBe(true);
  });

  /**
   * Two tools running at once, with their results coming back the other way round.
   *
   * Both harnesses run tools concurrently, so this is the ordinary case rather than a
   * contrived one, and it is the case where pairing by tool *name* silently attributes one
   * command's output to the other command. `callId` is the only thing that can pair them —
   * and for Claude Code it is the only thing available at all, because a `tool_result`
   * block carries no tool name.
   */
  test("concurrent tool calls keep their own call ids when results arrive reversed", async () => {
    const { app, fake } = await watching();
    fake.watch.send(
      liveActivity({
        id: "activity:1",
        kind: "tool.call",
        tool: "bash",
        callId: "c1",
        input: '{"command":"curl -s http://a/"}',
      }),
    );
    fake.watch.send(
      liveActivity({
        id: "activity:2",
        kind: "tool.call",
        tool: "bash",
        callId: "c2",
        input: '{"command":"curl -s http://b/"}',
      }),
    );
    // The second call answers first.
    fake.watch.send(
      liveActivity({
        id: "activity:3",
        kind: "tool.result",
        tool: "bash",
        callId: "c2",
        input: null,
        output: "from b",
        outcome: "ok",
      }),
    );
    fake.watch.send(
      liveActivity({
        id: "activity:4",
        kind: "tool.result",
        tool: "bash",
        callId: "c1",
        input: null,
        output: "from a",
        outcome: "failed",
      }),
    );

    // Arrival order is kept — nothing regroups or reorders the list — so the pairing has to
    // be carried on the items themselves.
    expect(app.liveItems.map((item) => [item.kind, item.callId])).toEqual([
      ["tool.call", "c1"],
      ["tool.call", "c2"],
      ["tool.result", "c2"],
      ["tool.result", "c1"],
    ]);
    // And pairing on the id gives the right answer where pairing on the tool name would
    // give whichever call to `bash` came first.
    const paired = (callId: string) =>
      app.liveItems
        .filter((item) => item.callId === callId)
        .map((item) => item.output ?? item.input);
    expect(paired("c1")).toEqual(['{"command":"curl -s http://a/"}', "from a"]);
    expect(paired("c2")).toEqual(['{"command":"curl -s http://b/"}', "from b"]);
  });

  test("a result the harness never named a call for carries no pairing at all", async () => {
    const { app, fake } = await watching();
    fake.watch.send(
      liveActivity({
        id: "activity:9",
        kind: "tool.result",
        tool: null,
        callId: null,
        input: null,
        output: "orphan",
        outcome: "ok",
      }),
    );
    // Null rather than the tool name: an unpairable result must read as unpairable, because
    // the alternative is attributing it to a call it may have nothing to do with.
    expect(app.liveItems[0]?.callId).toBeNull();
  });

  test("the record items this tab is shown do not carry a call id", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    expect(app.liveItems[0]?.callId).toBeNull();
  });

  test("switching target clears what the other one said, and opens one connection", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    expect(app.liveItems).toHaveLength(1);

    app.openTarget("other-corp");
    await settle();
    // A stale item here is actively misleading: it looks like the target in front of you
    // doing something it did not do.
    expect(app.liveTargetId).toBe("other-corp");
    expect(app.liveItems).toEqual([]);
    expect(app.liveCursor).toBe(0);
    expect(fake.watches).toHaveLength(2);
    expect(fake.watches[0]?.stopped()).toBe(true);
    expect(fake.watch.targetId).toBe("other-corp");
  });

  test("a frame from the connection this tab has left is dropped", async () => {
    const { app, fake } = await watching();
    const leaving = fake.watch;
    app.openTarget("other-corp");
    await settle();
    // A connection being torn down can deliver one more frame after the operator moved on.
    leaving.send(liveItem({ id: "record:stale", sequence: 99 }));
    expect(app.liveItems).toEqual([]);
    expect(app.liveCursor).toBe(0);
  });

  test("reopening the same target does not open a second connection", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    app.openTarget("acme-corp");
    await settle();
    // Two sockets delivering the same frames would be deduped by their ids, but a second
    // socket is still a second socket.
    expect(fake.watches).toHaveLength(1);
    expect(app.liveItems).toHaveLength(1);
  });

  test("signing out closes the connection and clears what it showed", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    app.signOut();
    // The connection carries a bearer that has just been dropped, so it goes with it.
    expect(fake.watches[0]?.stopped()).toBe(true);
    expect(app.liveWatching).toBe(false);
    expect(app.liveItems).toEqual([]);
    expect(app.liveTargetId).toBe("");
    // Stopping is not news: nothing went wrong.
    expect(app.liveDetail).toBe("");
  });

  test("a target the registry no longer holds stops the connection", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onTarget = () =>
      refused(
        new TargetNotFound({
          reason: "unknown_target",
          targetId: "gone",
          detail: "no target 'gone' is registered on this server",
        }),
      );
    await signIn(app);
    app.openTarget("gone");
    await settle();
    expect(app.screen).toBe("welcome");
    expect(fake.watches[0]?.stopped()).toBe(true);
    expect(app.liveWatching).toBe(false);
    expect(app.liveTargetId).toBe("");
  });

  /**
   * Resetting to a scenario takes the live transcript with it, socket included.
   *
   * The picker replaces the rail with mock rows no server has heard of, so a stream left
   * running would go on writing items attributed to a target that is no longer on screen —
   * and would hold a connection open against a server the picker has just walked away from.
   */
  test("reset closes the connection and forgets what it showed", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    expect(app.liveItems).toHaveLength(1);

    app.reset();
    expect(fake.watches[0]?.stopped()).toBe(true);
    expect(app.liveWatching).toBe(false);
    expect(app.liveItems).toEqual([]);
    expect(app.liveTargetId).toBe("");
    expect(app.liveCursor).toBe(0);
    expect(app.liveCaughtUp).toBe(false);
    expect(app.liveSkipped).toBe(0);
    expect(app.liveDetail).toBe("");
    // And nothing is reopened: the rows `reset` installs are the prototype's.
    expect(fake.watches).toHaveLength(1);
  });

  /**
   * The memory of what has been shown is bounded, and the bound is out of reach in practice.
   *
   * Unbounded it grew one string per narrated moment for as long as a tab stayed open, which
   * for an agent working overnight was the one structure here with no ceiling. What the
   * bound costs is that an id evicted after `LIVE_IDS_KEPT` newer items could be shown
   * twice — reachable only from a server that re-sent it, which within a connection it never
   * does.
   */
  test("the id memory is bounded, and still dedupes everything on screen", async () => {
    const { app, fake } = await watching();
    for (let n = 1; n <= App.LIVE_IDS_KEPT + 10; n += 1) {
      fake.watch.send(liveItem({ id: `record:e${n}`, sequence: n }));
    }
    // Re-delivering the newest is still a no-op, which is the case that actually happens.
    const before = app.liveItems.length;
    fake.watch.send(
      liveItem({
        id: `record:e${App.LIVE_IDS_KEPT + 10}`,
        sequence: App.LIVE_IDS_KEPT + 10,
      }),
    );
    expect(app.liveItems).toHaveLength(before);
    // And every id still on screen is remembered: the eviction window is four times the
    // number of items kept, so nothing visible can have been forgotten.
    for (const item of app.liveItems) {
      const length = app.liveItems.length;
      fake.watch.send(item);
      expect(app.liveItems).toHaveLength(length);
    }
  });

  test("a very long run keeps the newest items and not the oldest", async () => {
    const { app, fake } = await watching();
    for (let n = 1; n <= App.LIVE_KEPT + 5; n += 1) {
      fake.watch.send(liveItem({ id: `record:e${n}`, sequence: n }));
    }
    expect(app.liveItems).toHaveLength(App.LIVE_KEPT);
    // Dropping the oldest is sound here in a way it would not be on the server: everything
    // on the record channel is still in the target's event log, and the cursor still says
    // where this tab had got to.
    expect(app.liveItems[0]?.sequence).toBe(6);
    expect(app.liveItems[App.LIVE_KEPT - 1]?.sequence).toBe(App.LIVE_KEPT + 5);
    expect(app.liveCursor).toBe(App.LIVE_KEPT + 5);
  });
});

/* ── Noticing a connection that stopped speaking ─────────────────────────────── */

/**
 * The silence watchdog, driven by hand.
 *
 * **What it is for.** Observed in a browser: through the dev server's `/api` proxy the
 * downstream response stayed open after the upstream closed, so the stream never ended,
 * nothing failed, and the transcript sat showing `Live` with a cursor that would never move
 * again. Any buffering reverse proxy can do the same. The stream ending is therefore not a
 * signal that can be relied on, and silence is the only evidence of a drop that does not
 * depend on someone telling us.
 *
 * Every test here fires the timer on purpose rather than waiting for it — see
 * `test/fakeCountdown.ts`. That is what makes "a frame re-armed it" a statement about which
 * timers are outstanding instead of a statement about how fast this machine is.
 */
describe("the live transcript's silence watchdog", () => {
  const watching = async (): Promise<{
    app: App;
    fake: FakeServer;
    clock: FakeCountdown;
  }> => {
    const opened = open();
    opened.fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    await signIn(opened.app);
    opened.app.openTarget("acme-corp");
    await settle();
    return opened;
  };

  test("opening a connection arms it, at twice the server's heartbeat", async () => {
    const { clock } = await watching();
    expect(clock.live).toHaveLength(1);
    // The limit comes from the contract, where the server's heartbeat is also defined, so
    // the two cannot drift into a client that gives up on a healthy connection.
    expect(clock.latest.ms).toBe(LIVE_SILENCE_LIMIT_SECONDS * 1_000);
  });

  // The frames here name no session (`attemptId: null`): a session's frame also arms the
  // Agent sessions refresh (A7 U8b), a second timer this watchdog has nothing to do with.
  test("every frame re-arms it, and only one is ever outstanding", async () => {
    const { fake, clock } = await watching();
    const first = clock.latest;

    fake.watch.send(liveOpened({ from: 0, latest: 1 }));
    expect(first.cancelled).toBe(true);
    expect(clock.live).toHaveLength(1);

    const second = clock.latest;
    fake.watch.send(
      liveItem({ id: "record:e1", sequence: 1, attemptId: null }),
    );
    expect(second.cancelled).toBe(true);
    expect(clock.live).toHaveLength(1);
  });

  /**
   * A heartbeat alone keeps it alive, which is the whole reason this cannot false-positive.
   *
   * The server sends a `LiveCursor` every heartbeat whether or not anything is happening, so
   * a quiet target and a long slow catch-up both keep producing frames. Keying liveness off
   * *items* would have made a run that is thinking for a minute look dead.
   */
  test("cursor frames alone keep it alive, so a quiet target is not read as dropped", async () => {
    const { app, fake, clock } = await watching();
    for (let beat = 1; beat <= 5; beat += 1) {
      const armed = clock.latest;
      fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
      expect(armed.cancelled).toBe(true);
    }
    expect(app.liveWatching).toBe(true);
    expect(app.liveDetail).toBe("");
    expect(clock.live).toHaveLength(1);
  });

  test("a duplicate frame still counts as evidence of life", async () => {
    const { app, fake, clock } = await watching();
    fake.watch.send(
      liveItem({ id: "record:e1", sequence: 1, attemptId: null }),
    );
    const armed = clock.latest;
    // Already shown, so it changes nothing on screen — but it arrived, so the socket works.
    // A reconnect that re-read a range would otherwise look like silence.
    fake.watch.send(
      liveItem({ id: "record:e1", sequence: 1, attemptId: null }),
    );
    expect(armed.cancelled).toBe(true);
    expect(app.liveItems).toHaveLength(1);
  });

  test("when it fires, the tab stops claiming to be live and says why", async () => {
    const { app, fake, clock } = await watching();
    fake.watch.send(
      liveItem({ id: "record:e1", sequence: 1, attemptId: null }),
    );
    clock.fire();

    expect(app.liveWatching).toBe(false);
    // The connection is actually closed, not merely relabelled: a socket left open would
    // keep a credential in use and go on buffering frames nobody reads.
    expect(fake.watch.stopped()).toBe(true);
    // Said as silence rather than as a diagnosis — we do not know it is dead, we know
    // nothing has arrived for long enough that it cannot be called live.
    expect(app.liveDetail).toContain("Reconnecting");
    expect(app.liveDetail).toContain(String(LIVE_SILENCE_LIMIT_SECONDS));
    // What arrived is kept, and so is the cursor: both are still true.
    expect(app.liveItems).toHaveLength(1);
    expect(app.liveCursor).toBe(1);
  });

  test("it waits before reconnecting after a silent connection", async () => {
    const { app, fake, clock } = await watching();
    const before = fake.watches.length;
    clock.fire();
    // Backoff avoids a hot loop against a stopped server.
    expect(fake.watches).toHaveLength(before);
    expect(app.liveReconnecting).toBe(true);
    expect(clock.latest.ms).toBe(1_000);
    clock.fire();
    expect(fake.watches).toHaveLength(before + 1);
    expect(fake.watch.cursor).toBe(app.liveCursor);
  });

  test("switching target cancels the old watchdog and arms one for the new connection", async () => {
    const { app, fake, clock } = await watching();
    const forOldTarget = clock.latest;

    app.openTarget("other-corp");
    await settle();
    expect(forOldTarget.cancelled).toBe(true);
    expect(clock.live).toHaveLength(1);

    // And the cancelled one cannot come back to life and blank the new target's transcript.
    fake.watches[1]?.send(liveItem({ id: "record:n1", sequence: 1 }));
    forOldTarget.fire();
    expect(app.liveWatching).toBe(true);
    expect(app.liveTargetId).toBe("other-corp");
    expect(app.liveDetail).toBe("");
    expect(app.liveItems).toHaveLength(1);
  });

  test("signing out cancels it", async () => {
    const { app, clock } = await watching();
    const armed = clock.latest;
    app.signOut();
    expect(armed.cancelled).toBe(true);
    expect(clock.live).toHaveLength(0);
  });

  test("resetting cancels it", async () => {
    const { app, clock } = await watching();
    const armed = clock.latest;
    app.reset();
    expect(armed.cancelled).toBe(true);
    expect(clock.live).toHaveLength(0);
  });

  test("stopping the connection cancels it", async () => {
    const { app, clock } = await watching();
    const armed = clock.latest;
    app.stopLive();
    expect(armed.cancelled).toBe(true);
    expect(clock.live).toHaveLength(0);
  });

  test("a connection that ends on its own cancels it, and keeps its own words", async () => {
    const { app, fake, clock } = await watching();
    const armed = clock.latest;
    fake.watch.close({ _tag: "failed", detail: "Failed to fetch" });
    expect(armed.cancelled).toBe(true);
    // The close said what happened; a watchdog firing afterwards would overwrite that with
    // a vaguer sentence about silence.
    expect(app.liveDetail).toContain("Reconnecting");
  });

  test("an expired session cancels it rather than leaving it to fire after sign-out", async () => {
    const { app, fake, clock } = await watching();
    const armed = clock.latest;
    fake.watch.close({ _tag: "unauthenticated" });
    expect(armed.cancelled).toBe(true);
    expect(app.screen).toBe("connect");
    expect(app.connectError).toBe("expired");
  });
});

describe("a page put in the back/forward cache (goal port P7)", () => {
  /*
   * Chrome keeps a page left by a navigation in its back/forward cache, and its open
   * `/live` stream kept its connection: after a few navigations the new page's API calls
   * queued behind six old feeds. Leaving closes the feed; coming back reopens it after
   * the cursor it had.
   */
  test("leaving closes the live feed, and coming back re-watches the same target after its cursor", async () => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    const first = fake.watch;
    first.send(liveOpened({ from: 0, latest: 1 }));
    first.send(liveItem({ id: "record:e1", sequence: 1, kind: "run.settled" }));
    first.send(liveCursor({ sequence: 1, caughtUp: true }));
    const opened = fake.countOf("watchLive");

    app.pageHidden();
    expect(first.stopped()).toBe(true);
    expect(app.liveWatching).toBe(false);
    expect(fake.countOf("watchLive")).toBe(opened);

    app.pageShown();
    expect(fake.countOf("watchLive")).toBe(opened + 1);
    expect(fake.watch.targetId).toBe("acme-corp");
    expect(fake.watch.cursor).toBe(1);
    expect(app.liveWatching).toBe(true);
    // Shown again with nothing left: nothing more opens.
    app.pageShown();
    expect(fake.countOf("watchLive")).toBe(opened + 1);
  });

  test("a page left before it watched anything reopens nothing", async () => {
    const { app, fake } = open();
    await signIn(app);
    app.pageHidden();
    app.pageShown();
    expect(fake.countOf("watchLive")).toBe(0);
  });
});

describe("the goal conversation", () => {
  /** Signs in, opens a target holding one active goal, and opens that goal. */
  const onGoal = async (
    arrange: (fake: FakeServer) => void = () => {},
  ): Promise<[App, FakeServer]> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    arrange(fake);
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();
    return [app, fake];
  };

  /*
   * Goal port P7: one dock, two kinds of question in one goal-agent session — a critical
   * action of bit's and the harness's own question tool. Neither covers the other: one
   * that arrives behind the docked one waits, and comes up once the docked one is gone.
   */
  test("a question arriving while another is docked waits its turn, and comes up once the docked one settles (goal port P7)", async () => {
    const asked = (
      questionId: string,
      tag?: "critical",
    ): import("@bit/contracts").PendingQuestion => ({
      questionId,
      harnessSessionId: "ses_goal",
      fields: [
        {
          key: questionId,
          header: "Q",
          question: `Question ${questionId}?`,
          kind: "one",
          options: [
            { label: "Yes", description: null },
            { label: "No", description: null },
          ],
          custom: true,
          required: false,
        },
      ],
      askedAt: 1,
      answerability: "live",
      ...(tag === undefined ? {} : { tag }),
      attemptId: null,
      roundId: null,
      goalId: "goal_1",
      goalSessionId: "goal_1",
      importId: null,
    });
    const frame = (
      questionId: string,
      question: import("@bit/contracts").PendingQuestion | null,
    ) => ({
      _tag: "question" as const,
      questionId,
      question,
      settled: question === null ? ("withdrawn" as const) : null,
      attemptId: null,
      roundId: null,
      goalId: "goal_1",
      goalSessionId: "goal_1",
      importId: null,
      at: Date.now(),
    });
    // What the session still waits on, as the server serves it: whatever is left.
    let waiting: import("@bit/contracts").PendingQuestion | null = null;
    const [app, fake] = await onGoal((fake) => {
      fake.onGoalConversation = (_baseUrl, targetId, goalId) =>
        ok(
          goalConversationView({
            targetId,
            goalId,
            goalSessionId: "goal_1",
            question: waiting,
          }),
        );
    });

    // The harness's question docks; a critical action asked behind it does not cover it.
    app.applyLiveFrame("acme-corp", frame("toolu_1", asked("toolu_1")));
    app.applyLiveFrame("acme-corp", frame("cra_1", asked("cra_1", "critical")));
    expect(app.goalQuestion?.questionId).toBe("toolu_1");

    // Answered: the critical action comes up, read from the session.
    waiting = asked("cra_1", "critical");
    await app.answerGoalQuestion({ toolu_1: ["Yes"] });
    await settle();
    expect(app.goalQuestion?.questionId).toBe("cra_1");
    expect(app.goalQuestion?.tag).toBe("critical");

    // The other way round: a harness question behind the critical one waits, and comes
    // up when the critical one is withdrawn.
    app.applyLiveFrame("acme-corp", frame("toolu_2", asked("toolu_2")));
    expect(app.goalQuestion?.questionId).toBe("cra_1");
    waiting = asked("toolu_2");
    app.applyLiveFrame("acme-corp", frame("cra_1", null));
    await settle();
    expect(app.goalQuestion?.questionId).toBe("toolu_2");
    // A settled frame for a question not docked leaves the dock alone.
    const reads = fake.countOf("goalConversation");
    app.applyLiveFrame("acme-corp", frame("cra_9", null));
    await settle();
    expect(app.goalQuestion?.questionId).toBe("toolu_2");
    expect(fake.countOf("goalConversation")).toBe(reads);
    // The harness may still list a question a moment after taking its answer: the
    // question just settled is never docked again.
    waiting = asked("toolu_2");
    await app.answerGoalQuestion({ toolu_2: ["No"] });
    await settle();
    expect(fake.countOf("goalConversation")).toBe(reads + 1);
    expect(app.goalQuestion).toBeUndefined();
  });

  test("opening a goal reads its conversation, and a fresh goal has none", async () => {
    const [app, fake] = await onGoal();

    expect(fake.calls.map((call) => call.method)).toContain("goalConversation");
    expect(app.goalConversationState).toBe("ready");
    expect(app.goalConversationGoalId).toBe("goal_1");
    // `absent` is the default the fake answers with, and the chat renders it by showing no
    // group at all: "there is no conversation" is not one of the three ways a conversation
    // can have no prose.
    expect(app.goalConversation?.source).toBe("absent");
    expect(app.goalConversationChat.groups).toEqual([]);

    app.closeGoal();
    expect(app.goalConversation).toBeUndefined();
    expect(app.goalConversationGoalId).toBe("");
  });

  test("a sent message clears the composer and appears as this tab's own turn", async () => {
    const [app, fake] = await onGoal();
    app.goalMessage = "  look at the lockout path  ";
    await app.sendGoalMessage();

    const sent = fake.calls.find((call) => call.method === "sendGoalMessage");
    // Trimmed before it goes: the payload decoder refuses an empty message, and leading
    // whitespace is not something an operator meant to send.
    expect(sent?.args[3]).toBe("look at the lockout path");
    expect(app.goalMessage).toBe("");
    expect(app.goalSending).toBe(false);
    expect(app.goalTurns.map((turn) => turn.text)).toEqual([
      "look at the lockout path",
    ]);
    // The turn is in the chat, which now has a group even though the replay said `absent`:
    // the operator's own message is enough of a conversation to render.
    expect(app.goalConversationChat.groups).toHaveLength(1);
    expect(
      liveRows(app.goalConversationChat.groups[0]).map((row) => row.item.body),
    ).toEqual(["look at the lockout path"]);
    // And the agent owes an answer until something arrives for this goal.
    expect(app.goalAwaiting).toBe(true);
  });

  test("re-sending a sentence the replay already holds still shows it", async () => {
    /*
     * The false positive, end to end through the app rather than through `chat.ts` alone:
     * the replay is read when the goal opens, so by the time the operator types it is stale,
     * and a repeated short sentence must not be cancelled against the old entry.
     *
     * `goalConversationThrough` is what carries the bound — the number of turns sent when
     * the replay was *asked for*, which here is zero — and this test is what proves it is
     * plumbed rather than merely present in `chat.ts`.
     */
    const [app] = await onGoal((fake) => {
      fake.onGoalConversation = (_baseUrl, targetId, goalId) =>
        ok(
          goalConversationView({
            targetId,
            goalId,
            harnessSessionId: "ses_goal_1",
            live: true,
            source: "harness",
            ephemeral: true,
            items: [
              replayItem(0, "turn.operator", "ok"),
              replayItem(1, "turn.reply", "done"),
            ],
            note: "From Pi, which may delete it.",
          }),
        );
      fake.onSendGoalMessage = (_baseUrl, targetId, goalId) =>
        ok(
          goalTurnAccepted({
            targetId,
            goalId,
            conversation: "continued",
            note: "",
          }),
        );
    });
    expect(app.goalConversationThrough).toBe(0);

    app.goalMessage = "ok";
    await app.sendGoalMessage();
    await settle();

    expect(app.goalTurns.map((turn) => turn.text)).toEqual(["ok"]);
    // The row the operator just typed, on screen rather than swallowed.
    expect(
      liveRows(app.goalConversationChat.groups[0]).map((row) => row.item.body),
    ).toEqual(["ok"]);
  });

  test("a turn sent while the replay is in flight survives the answer", async () => {
    /*
     * The regression the bound exists to prevent, and the one the bound alone does not pin:
     * capturing `replayedThrough` **late** — when the replay returns rather than before the
     * request leaves — passes every other test in this suite while reintroducing the
     * swallowed message.
     *
     * The window is a real one: a replay round trip is long enough to type into, and the
     * answer describes the harness's log as of when the *request* left. A turn sent during
     * the trip cannot be in that answer, so it must never be cancelled against it — however
     * much the answer happens to agree with its text.
     */
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    fake.onGoalConversation = (_baseUrl, targetId, goalId) =>
      ok(
        goalConversationView({
          targetId,
          goalId,
          harnessSessionId: "ses_goal_1",
          live: true,
          source: "harness",
          ephemeral: true,
          // The answer agrees with what is about to be typed, which is what makes a
          // text-only cancellation fire.
          items: [replayItem(0, "turn.operator", "ok")],
          note: "From Pi, which may delete it.",
        }),
      );
    fake.onSendGoalMessage = (_baseUrl, targetId, goalId) =>
      ok(
        goalTurnAccepted({
          targetId,
          goalId,
          // `continued`, so the send does not itself re-read the replay: the one read under
          // test has to still be the one in flight.
          conversation: "continued",
          note: "",
        }),
      );
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();

    // The replay is held open from before the goal is opened, so it is in flight for the
    // whole of the send below.
    const answer = fake.hold("goalConversation");
    app.openGoal("goal_1");
    await settle();
    expect(app.goalConversationState).toBe("loading");

    app.goalMessage = "ok";
    await app.sendGoalMessage();
    expect(app.goalTurns.map((turn) => turn.text)).toEqual(["ok"]);

    // Now the replay lands, carrying an "ok" of its own from earlier in the history.
    answer();
    await settle();

    expect(app.goalConversationState).toBe("ready");
    /*
     * The operator's own words, still on the screen. **This assertion first**, because it
     * is the defect: with the capture moved late this reads `[]` — the message was
     * delivered and is nowhere to be seen — and a test that failed on the bookkeeping
     * instead would report the cause rather than the harm.
     */
    expect(
      liveRows(app.goalConversationChat.groups[0]).map((row) => row.item.body),
    ).toEqual(["ok"]);
    // And the bookkeeping that makes it true: captured before the request left, so a turn
    // sent during the trip is out of this answer's reach. A late capture reads
    // `goalTurns.length` here and makes it 1.
    expect(app.goalConversationThrough).toBe(0);
  });

  test("leaving a goal and coming back cannot let the old answer swallow a re-sent turn", async () => {
    /*
     * The A → B → A navigation, and the reason `replayedThrough` alone could not hold it.
     *
     * That bound is a **count** — how many of this tab's turns had been sent when a replay
     * was asked for — and `#clearGoalConversation` renumbers turns from 1 on every
     * navigation. So an answer to the first visit's read, landing after the operator has
     * been to another goal and back, passes the `openGoalId === goalId` guard (it is the
     * same goal), installs the first visit's count of 1, and makes the second visit's
     * freshly re-sent turn 1 a cancellation candidate again. If the stale replay happens to
     * contain that sentence — "ok", "yes", "continue" — the message is delivered and
     * appears nowhere, which is the exact harm slice 9 called worse than showing it twice.
     *
     * A per-visit token is the fix: an answer from a visit nobody is on is dropped whole.
     *
     * `holdOne` rather than `hold`, and that is what makes this reproducible at all: the
     * stale answer has to land **after** the two reads the navigation itself issues, or the
     * last writer wins and the defect hides.
     */
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({
        goals: [
          goalView({ targetId, goalId: "goal_1" }),
          goalView({ targetId, goalId: "goal_2" }),
        ],
      });
    fake.onGoalConversation = (_baseUrl, targetId, goalId) =>
      ok(
        goalConversationView({
          targetId,
          goalId,
          harnessSessionId: "ses_goal_1",
          live: true,
          source: "harness",
          ephemeral: true,
          // An "ok" from earlier in the history, which is what a text-only cancellation
          // fires on.
          items: [replayItem(0, "turn.operator", "ok")],
          note: "From Pi, which may delete it.",
        }),
      );
    fake.onSendGoalMessage = (_baseUrl, targetId, goalId) =>
      ok(
        goalTurnAccepted({
          targetId,
          goalId,
          // `continued`, so a send never re-reads the replay: the reads in this test are
          // exactly the three the navigation makes.
          conversation: "continued",
          note: "",
        }),
      );
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();

    // Visit one, with a turn of its own, so the read below is asked for with a count of 1.
    app.openGoal("goal_1");
    await settle();
    app.goalMessage = "ok";
    await app.sendGoalMessage();
    expect(app.goalTurns).toHaveLength(1);

    // The stale read: asked for during visit one, parked, and released at the end.
    const releaseStale = fake.holdOne("goalConversation");
    void app.loadGoalConversation("goal_1");

    // Away and back. Both visits' own reads answer immediately, because the gate above was
    // one-shot.
    app.openGoal("goal_2");
    await settle();
    app.openGoal("goal_1");
    await settle();
    // Visit three's turns are numbered from 1 again, which is the whole mechanism.
    expect(app.goalTurns).toEqual([]);

    app.goalMessage = "ok";
    await app.sendGoalMessage();
    expect(app.goalTurns.map((turn) => turn.index)).toEqual([1]);

    // And now the first visit's answer arrives.
    releaseStale();
    await settle();

    /*
     * The operator's own words, still on screen. **This assertion first**, because it is
     * the harm: without the token this reads `[]` — the message reached the agent and the
     * chat shows nothing, so the operator cannot tell whether it was sent.
     */
    expect(
      liveRows(app.goalConversationChat.groups[0]).map((row) => row.item.body),
    ).toEqual(["ok"]);
    // The bookkeeping underneath it: the stale answer installed nothing, so the bound is
    // still visit three's own zero rather than visit one's one.
    expect(app.goalConversationThrough).toBe(0);
  });

  test("a refused message keeps the text and says why, with no turn invented", async () => {
    const [app] = await onGoal((fake) => {
      fake.onSendGoalMessage = () =>
        refused(
          new GoalConversationRefused({
            reason: "goal_not_active",
            detail: "goal goal_1 is abandoned, so its authority has ended",
          }),
        );
    });
    app.goalMessage = "anything";
    await app.sendGoalMessage();

    // The agent did not hear it, so there is no row claiming it did — a chat that invented
    // a turn for a refused message would be the one lie this surface cannot afford.
    expect(app.goalTurns).toEqual([]);
    expect(app.goalConversationChat.groups).toEqual([]);
    // The text stays, so it can be sent again once whatever was wrong is fixed.
    expect(app.goalMessage).toBe("anything");
    expect(app.goalSendDetail).toContain("abandoned");
  });

  test("a turn that opened a conversation after a restart says so above the composer", async () => {
    /*
     * The spec's §5, as the operator meets it. The grant died with the process and the row
     * did not, so this message opened a *new* conversation — and the words still on screen
     * belong to the old one. A silent second conversation on the same goal looks from here
     * exactly like the old one continuing, which is why the note is rendered rather than
     * logged.
     */
    const [app] = await onGoal((fake) => {
      fake.onGoalConversation = (_baseUrl, targetId, goalId) =>
        ok(
          goalConversationView({
            targetId,
            goalId,
            harnessSessionId: "ses_before",
            live: false,
            source: "harness",
            ephemeral: true,
            items: [replayItem(0, "turn.reply", "earlier words")],
            note: "From Claude Code. This conversation was opened by a server process that is no longer running.",
          }),
        );
      fake.onSendGoalMessage = (_baseUrl, targetId, goalId) =>
        ok(
          goalTurnAccepted({
            targetId,
            goalId,
            harnessSessionId: "ses_after",
            conversation: "opened",
            priorUnavailable: true,
            note: "This goal had a conversation on session ses_before, which this server process no longer holds — a restart ends a conversation.",
          }),
        );
    });

    // Before the message: the words are here and the conversation is not continuable.
    expect(app.goalConversation?.live).toBe(false);
    expect(app.goalConversationChat.groups[0]?.prose._tag).toBe("replayed");

    app.goalMessage = "are you still there?";
    await app.sendGoalMessage();
    await settle();

    expect(app.goalSessionNote).toContain("restart ends a conversation");
    expect(app.goalSessionNote).toContain("ses_before");
  });

  test("a chat the server let go says so on an open page, and an earlier reopen's note goes (round idlechats)", async () => {
    let live = true;
    const [app, fake] = await onGoal((fake) => {
      fake.onGoalConversation = (_baseUrl, targetId, goalId) =>
        ok(
          goalConversationView({
            targetId,
            goalId,
            harnessSessionId: "ses_1",
            live,
            source: "harness",
            ephemeral: true,
            items: [replayItem(0, "turn.reply", "earlier words")],
            note: "From Claude Code.",
          }),
        );
    });
    app.goalSessionNote = "this message picked it up again";
    app.goalMessage = "a draft";
    const closed = (goalSessionId: string) =>
      app.applyLiveFrame("acme-corp", {
        _tag: "connection",
        state: "closed",
        detail: "",
        attemptId: null,
        roundId: null,
        goalId: "goal_1",
        goalSessionId,
        importId: null,
        at: Date.now(),
      });
    const reads = fake.countOf("goalConversation");
    // Another of the goal's chats: not the one on screen.
    closed("gss_other");
    await settle();
    expect(fake.countOf("goalConversation")).toBe(reads);
    // A message is on its way: its answer reads the chat.
    app.goalSending = true;
    closed("goal_1");
    await settle();
    expect(fake.countOf("goalConversation")).toBe(reads);
    app.goalSending = false;

    live = false;
    closed("goal_1");
    await settle();
    expect(app.goalConversation?.live).toBe(false);
    expect(app.goalSessionNote).toBe("");
    expect(app.goalMessage).toBe("a draft");
  });

  test("a continued turn says nothing new and does not re-read the replay", async () => {
    const [app, fake] = await onGoal((fake) => {
      fake.onSendGoalMessage = (_baseUrl, targetId, goalId) =>
        ok(
          goalTurnAccepted({
            targetId,
            goalId,
            conversation: "continued",
            priorUnavailable: false,
            note: "",
          }),
        );
    });
    const readsBefore = fake.calls.filter(
      (call) => call.method === "goalConversation",
    ).length;

    app.goalMessage = "and the admin console?";
    await app.sendGoalMessage();
    await settle();

    // Nothing to say: a continued turn changes nothing the replay said, and re-reading it
    // would replace the block an operator is reading mid-sentence.
    expect(app.goalSessionNote).toBe("");
    expect(
      fake.calls.filter((call) => call.method === "goalConversation").length,
    ).toBe(readsBefore);
  });

  test("narration for this goal answers the turn and clears the waiting state", async () => {
    const [app, fake] = await onGoal();
    app.goalMessage = "what is happening?";
    await app.sendGoalMessage();
    expect(app.goalAwaiting).toBe(true);

    // The agent's reply, over the target's own live connection, carrying the goal it
    // belongs to — which is the field that puts it in this conversation rather than in the
    // planner's.
    fake.watch.send(liveOpened());
    fake.watch.send(
      liveActivity({
        // `activity:<n>` is the server's own id for a narration entry, and the number is
        // what the join reads: an id this tab could not parse would be treated as having
        // no order at all, which is right for a record and wrong for narration.
        id: "activity:7",
        goalId: "goal_1",
        roundId: null,
        kind: "turn.reply",
        body: "One round has run so far.",
      }),
    );
    await settle();

    expect(app.goalAwaiting).toBe(false);
    expect(
      liveRows(app.goalConversationChat.groups[0]).map((row) => row.item.body),
    ).toEqual(["what is happening?", "One round has run so far."]);
  });

  test("a provider's retry stands until the session says anything else (harness instances, slice 1)", async () => {
    const [app] = await onGoal();
    const subject = {
      attemptId: null,
      roundId: null,
      goalId: "goal_1",
      importId: null,
      at: Date.now(),
    };
    const retry = (attempt: number) => ({
      _tag: "retry" as const,
      attempt,
      maxRetries: 10,
      delayMs: 2_000,
      status: 429,
      error: "rate_limit",
      ...subject,
    });
    app.applyLiveFrame("acme-corp", retry(1));
    app.applyLiveFrame("acme-corp", retry(2));
    expect(app.liveRetry["goal:goal_1"]?.attempt).toBe(2);
    // Another session's frame leaves it standing.
    app.applyLiveFrame("acme-corp", {
      _tag: "turnEnded",
      ...subject,
      goalId: null,
      roundId: "rnd_1",
    });
    expect(app.liveRetry["goal:goal_1"]?.attempt).toBe(2);
    // The call answered: its usage clears it.
    app.applyLiveFrame("acme-corp", {
      _tag: "usage",
      callId: "msg_1",
      promptTokens: 10,
      outputTokens: null,
      contextLimit: null,
      compactionAt: null,
      model: null,
      ...subject,
    });
    expect(app.liveRetry["goal:goal_1"]).toBeUndefined();
    // And a turn's end, when the retries ran out.
    app.applyLiveFrame("acme-corp", retry(1));
    app.applyLiveFrame("acme-corp", { _tag: "turnEnded", ...subject });
    expect(app.liveRetry["goal:goal_1"]).toBeUndefined();
  });
});

/**
 * The goal pill's line under the box (bug-forge C2 fix 2, L2): said in the words for the
 * moment it was switched in, past tense once a running turn has ended, and gone once the
 * next message it talks about has run.
 */
describe("the goal model switch's notice", () => {
  const onSession = async (
    state: "running" | "idle",
  ): Promise<[App, FakeServer]> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    fake.onGoalSessions = (_baseUrl, _targetId, goalId) =>
      ok({
        goalId,
        sessions: [
          {
            goalSessionId: "goal_1",
            goalId,
            title: null,
            state,
            live: true,
            harnessSessionId: "ses_1",
            harnessInstanceId: "claude-code",
            model: "claude-haiku-4-5",
            openedAt: 100,
            lastActiveAt: 150,
            endedAt: null,
            pendingCritical: 0,
            fullAccess: true,
          },
        ],
      });
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "chat");
    await settle();
    return [app, fake];
  };
  const turnEnded = (app: App) =>
    app.applyLiveFrame("acme-corp", {
      _tag: "turnEnded",
      attemptId: null,
      roundId: null,
      goalId: "goal_1",
      goalSessionId: "goal_1",
      importId: null,
      at: 1,
    });

  test("a switch while the session's turn runs says the step it is on finishes on the old model, and the past tense once the turn ends", async () => {
    const [app] = await onSession("running");
    expect(await app.switchGoalModel("claude-sonnet-5", undefined)).toBe(true);
    expect(app.goalModelNoticeShown).toBe(
      "Now on claude-sonnet-5. The goal agent takes it from its next model call: the step it is on now finishes on claude-haiku-4-5.",
    );
    turnEnded(app);
    expect(app.goalModelNoticeShown).toBe(
      "Now on claude-sonnet-5. The turn that was running finished its step on claude-haiku-4-5 and used the new model for any model call after it. Your next message runs on it.",
    );
  });

  test("a switch between turns says the next message runs on it, and goes once that message has run", async () => {
    const [app] = await onSession("idle");
    expect(await app.switchGoalModel("claude-sonnet-5", undefined)).toBe(true);
    expect(app.goalModelNoticeShown).toBe(
      "Now on claude-sonnet-5. Your next message runs on it.",
    );
    // A turn that ends before any message was sent leaves it: its next message is still to run.
    turnEnded(app);
    expect(app.goalModelNoticeShown).toBe(
      "Now on claude-sonnet-5. Your next message runs on it.",
    );
    app.goalMessage = "which model are you on?";
    await app.sendGoalMessage();
    await settle();
    expect(app.goalModelNoticeShown).not.toBe("");
    turnEnded(app);
    expect(app.goalModelNoticeShown).toBe("");
  });
});

describe("several goal-agent sessions per goal (slice 6a)", () => {
  const onGoal = async (
    arrange: (fake: FakeServer) => void = () => {},
    session?: string,
  ): Promise<[App, FakeServer]> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    fake.onGoalSessions = (_baseUrl, _targetId, goalId) =>
      ok({
        goalId,
        sessions: [
          {
            goalSessionId: "gas_2",
            goalId,
            title: null,
            state: "needs_attention",
            live: true,
            harnessSessionId: "ses_2",
            harnessInstanceId: "pi",
            model: "m",
            openedAt: 200,
            lastActiveAt: 300,
            endedAt: null,
            pendingCritical: 1,
            fullAccess: true,
          },
          {
            goalSessionId: "goal_1",
            goalId,
            title: null,
            state: "idle",
            live: false,
            harnessSessionId: "ses_1",
            harnessInstanceId: "pi",
            model: "m",
            openedAt: 100,
            lastActiveAt: 150,
            endedAt: null,
            pendingCritical: 0,
            fullAccess: false,
          },
        ],
      });
    arrange(fake);
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1", "chat", session);
    await settle();
    return [app, fake];
  };

  test("a link's session is the one read, and the place carries it", async () => {
    const [app, fake] = await onGoal(() => {}, "gas_2");
    const read = fake.calls.filter(
      (call) => call.method === "goalConversation",
    );
    expect(read.at(-1)?.args[3]).toBe("gas_2");
    expect(app.goalChatSession).toBe("gas_2");
    expect(app.goalChatSessionView?.state).toBe("needs_attention");
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/goals/goal_1/chat?session=gas_2",
    );
  });

  test("switching sessions reads the other one and ends nothing", async () => {
    const [app, fake] = await onGoal(() => {}, "gas_2");
    app.goalMessage = "a draft for gas_2";
    app.openGoalSession("goal_1");
    await settle();
    expect(
      fake.calls.filter((call) => call.method === "goalConversation").at(-1)
        ?.args[3],
    ).toBe("goal_1");
    expect(app.goalChatSession).toBe("goal_1");
    expect(app.goalTurns).toEqual([]);
    expect(fake.calls.some((call) => call.method === "endGoalSession")).toBe(
      false,
    );
  });

  test("New session opens a fresh one with its first message, and the chat moves onto it", async () => {
    const [app, fake] = await onGoal(() => {}, "gas_2");
    app.startNewGoalSession();
    expect(app.goalNewSession).toBe(true);
    expect(app.goalChatSession).toBeUndefined();
    expect(app.goalConversationChat.groups).toEqual([]);
    app.goalMessage = "a fresh look at the export route";
    await app.sendGoalMessage();
    await settle();
    expect(fake.calls.some((call) => call.method === "newGoalSession")).toBe(
      true,
    );
    expect(fake.calls.some((call) => call.method === "sendGoalMessage")).toBe(
      false,
    );
    expect(app.goalNewSession).toBe(false);
    expect(app.goalSessionId).toBe("gas_new");
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/goals/goal_1/chat?session=gas_new",
    );
  });

  test("a message goes to the session on screen", async () => {
    const [app, fake] = await onGoal(() => {}, "gas_2");
    app.goalMessage = "hello";
    await app.sendGoalMessage();
    const sent = fake.calls.find((call) => call.method === "sendGoalMessage");
    expect(sent?.args[6]).toBe("gas_2");
  });

  test("another session's narration is not drawn in this one", async () => {
    const [app, fake] = await onGoal(() => {}, "gas_2");
    fake.watch.send(liveOpened());
    fake.watch.send(
      liveActivity({
        id: "activity:9",
        goalId: "goal_1",
        goalSessionId: "goal_1",
        roundId: null,
        kind: "turn.reply",
        body: "From the other session.",
      }),
    );
    fake.watch.send(
      liveActivity({
        id: "activity:10",
        goalId: "goal_1",
        goalSessionId: "gas_2",
        roundId: null,
        kind: "turn.reply",
        body: "From this session.",
      }),
    );
    await settle();
    const bodies = app.goalConversationChat.groups.flatMap((group) =>
      liveRows(group).map((row) => row.item.body),
    );
    expect(bodies).toEqual(["From this session."]);
  });

  test("Answer on a planner question opens the new session the server started", async () => {
    const [app, fake] = await onGoal((fake) => {
      fake.onPlannerChannels = (_baseUrl, _targetId, goalId) =>
        ok({
          goalId,
          questions: [
            {
              questionId: "pq_1",
              number: 1,
              roundId: "rnd_1",
              roundNumber: 1,
              stage: 1,
              question: "Which accounts are in scope?",
              suggestedAnswers: [],
              why: "",
              intentIds: [],
              state: "open",
              askedAt: 1,
              answer: null,
              earlierAnswers: [],
            },
          ],
          notes: [],
        } as never);
    }, "gas_2");
    await app.answerPlannerQuestion("pq_1");
    await settle();
    expect(
      fake.calls.some((call) => call.method === "answerPlannerQuestion"),
    ).toBe(true);
    expect(app.goalSessionId).toBe("gas_answer");
    expect(app.openGoalTab).toBe("chat");
    expect(app.goalTurns.map((turn) => turn.from)).toEqual(["bit"]);
  });

  test("Answer that opened the session leaves no session note under bit's line (fix 2, L1)", async () => {
    const [app, fake] = await onGoal((fake) => {
      fake.onPlannerChannels = (_baseUrl, _targetId, goalId) =>
        ok({
          goalId,
          questions: [
            {
              questionId: "pq_1",
              number: 1,
              roundId: "rnd_1",
              roundNumber: 1,
              stage: 1,
              question: "Which accounts are in scope?",
              suggestedAnswers: [],
              why: "",
              intentIds: [],
              state: "open",
              askedAt: 1,
              answer: null,
              earlierAnswers: [],
            },
          ],
          notes: [],
        } as never);
    }, "gas_2");
    fake.onAnswerPlannerQuestion = (_baseUrl, targetId, goalId) =>
      ok({
        targetId,
        goalId,
        goalSessionId: "gas_answer",
        harnessSessionId: "ses_goal",
        instanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        conversation: "opened",
        priorUnavailable: false,
        note: "This message opened a new session: the agent has not read this goal's other sessions.",
        acceptedAt: 1,
      });
    await app.answerPlannerQuestion("pq_1");
    await settle();
    expect(app.goalSessionId).toBe("gas_answer");
    expect(app.goalSessionNote).toBe("");
  });

  test("a session the goal does not list is reported, and takes no message (fix 1)", async () => {
    const [app] = await onGoal(() => {}, "gas_bogus");
    expect(app.goalSessionMissing).toBe(true);
    app.openGoalSession("gas_2");
    await settle();
    expect(app.goalSessionMissing).toBe(false);
  });

  test("End session asks the server and reads the list again", async () => {
    const [app, fake] = await onGoal(() => {}, "gas_2");
    const listed = fake.countOf("goalSessions");
    await app.endGoalSession("gas_2");
    await settle();
    const ended = fake.calls.find((call) => call.method === "endGoalSession");
    expect(ended?.args[3]).toBe("gas_2");
    expect(fake.countOf("goalSessions")).toBeGreaterThan(listed);
  });
});

/* ── The context meter ───────────────────────────────────────────────────────── */

/**
 * What this tab does with the usage frames, which is: keep the newest per session.
 *
 * `chat.ts` decides what a figure *says*; this is about which frame a pane is looking at,
 * and the two things that must not happen. A meter that summed these would read four to
 * five times high, because both drivers' cumulative figures re-count the cached prefix per
 * call (DECISIONS.md §24.4). A meter that showed the newest frame on the *target* would
 * show the planner round's context above the goal conversation and never say so.
 */
describe("the context meter", () => {
  const onGoal = async (
    arrange: (fake: FakeServer) => void = () => {},
  ): Promise<[App, FakeServer]> => {
    const { app, fake } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    fake.onGoals = (_baseUrl, targetId) =>
      ok({ goals: [goalView({ targetId, goalId: "goal_1" })] });
    fake.onGoalRounds = () =>
      ok({ rounds: [planRoundView({ roundId: "rnd_1" })] });
    arrange(fake);
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    app.openGoal("goal_1");
    await settle();
    return [app, fake];
  };

  const usage = (over: Partial<LiveUsage> = {}): LiveUsage => ({
    _tag: "usage",
    callId: "msg_1",
    promptTokens: 11_050,
    outputTokens: 0,
    contextLimit: 200_000,
    compactionAt: 170_000,
    model: null,
    attemptId: null,
    roundId: null,
    goalId: "goal_1",
    importId: null,
    at: AT,
    ...over,
  });

  test("each session's own call, and the newest of them, is what its pane shows", async () => {
    const [app, fake] = await onGoal();
    fake.watch.send(liveOpened({ from: 0, latest: 0 }));

    // A planner round's calls are another session's: the goal agent's pane ignores them.
    fake.watch.send(
      usage({ callId: "msg_r1", roundId: "rnd_1", goalId: null }),
    );
    await settle();
    expect(app.goalContextMeter).toBeUndefined();

    // The goal agent's own calls: the figure follows the last one — it is not their sum.
    for (const [callId, promptTokens] of [
      ["msg_1", 11_050],
      ["msg_2", 13_572],
      ["msg_3", 13_646],
      ["msg_4", 13_693],
    ] as const) {
      fake.watch.send(usage({ callId, promptTokens, outputTokens: 45 }));
    }
    await settle();
    expect(app.goalContextMeter?.callId).toBe("msg_4");
    expect(app.goalContextMeter?.tokens).toBe(13_738);
    expect(app.goalContextMeter?.percent).toBe(7);
  });

  test("a repeat of one call's id replaces it rather than counting twice", async () => {
    const [app, fake] = await onGoal();
    fake.watch.send(liveOpened({ from: 0, latest: 0 }));

    /*
     * Claude Code's shape: one API call arrives as several frames repeating one
     * `message.id` with a stale output count, and the turn's `result` then states the real
     * one under that same id. Three frames, one call: 21 388 sent, 16 generated.
     */
    fake.watch.send(
      usage({ callId: "msg_a", promptTokens: 21_388, outputTokens: null }),
    );
    fake.watch.send(
      usage({ callId: "msg_a", promptTokens: 21_388, outputTokens: null }),
    );
    fake.watch.send(
      usage({ callId: "msg_a", promptTokens: 21_388, outputTokens: 16 }),
    );
    await settle();

    expect(app.goalContextMeter?.tokens).toBe(21_404);
    expect(app.goalContextMeter?.outputStated).toBe(true);
    // Not three calls' worth, which is what a counter would have made of it.
    expect(app.goalContextMeter?.tokens).not.toBe(21_388 * 3);
  });

  test("a usage frame is not a transcript row, and does not dedupe like one", async () => {
    const [app, fake] = await onGoal();
    fake.watch.send(liveOpened({ from: 0, latest: 0 }));
    fake.watch.send(usage());
    fake.watch.send(usage({ promptTokens: 13_572 }));
    await settle();

    // Nothing of it reaches the items, so no chat renders a row per model call.
    expect(app.liveItems).toEqual([]);
    // And the second frame was applied rather than dropped as a duplicate: these carry no
    // item id, and "already shown" is not a question about a measurement.
    expect(app.goalContextMeter?.promptTokens).toBe(13_572);
  });

  test("leaving the target leaves its figures behind", async () => {
    const [app, fake] = await onGoal();
    fake.watch.send(liveOpened({ from: 0, latest: 0 }));
    fake.watch.send(usage());
    await settle();
    expect(app.goalContextMeter).toBeDefined();

    // Another target's screen must not carry this one's context figure, for the reason its
    // items do not.
    app.openTarget("other-target");
    await settle();
    expect(app.liveUsage).toEqual({});
  });
});

/*
 * A6 U5: a block while it is being written. The server sends partials — a reply or a thought
 * with `streaming: true`, the whole text so far, its own `activity:<n>` id — then the finished
 * block, all under one `blockId` (`live.ts`, "Partial items").
 */
describe("A6 U5: partial blocks on the live feed", () => {
  const watching = async () => {
    const { app, fake, clock } = open();
    fake.onTargets = () => ok([targetSummary({ id: "acme-corp" })]);
    await signIn(app);
    app.openTarget("acme-corp");
    await settle();
    return { app, fake, clock };
  };
  const block = (
    id: string,
    blockId: string,
    body: string,
    over: Partial<Parameters<typeof liveActivity>[0]> = {},
  ) =>
    liveActivity({
      id,
      importId: "imp_1",
      attemptId: null,
      kind: "turn.reply",
      headline: "Reply",
      tool: null,
      toolName: null,
      input: null,
      callId: null,
      body,
      blockId,
      // The call, as the server names it beside the block (A6 U5 review): these fixtures'
      // block ids are `<session>:<call>:<block>`, so it is what precedes the block.
      blockCall: blockId.replace(/:(?:text:|reasoning:)?\d+$/u, ""),
      ...over,
    });
  const partial = (
    id: string,
    blockId: string,
    body: string,
    over: Partial<Parameters<typeof liveActivity>[0]> = {},
  ) => block(id, blockId, body, { streaming: true, ...over });
  /** The item as a driver that could not name the call sends it. */
  const withoutCall = (item: LiveItem): LiveItem =>
    Object.fromEntries(
      Object.entries(item).filter(([key]) => key !== "blockCall"),
    ) as LiveItem;
  const shown = (app: App) =>
    app.liveItems.map(
      (item) =>
        `${item.id} ${item.streaming === true ? "partial" : "finished"} ${item.body}`,
    );

  test("the live connection asks for partials", async () => {
    const { fake } = await watching();
    // `FakeServer` records the cursor; the query itself is the client's, so read its source.
    const source = await Bun.file(
      new URL("../src/lib/client.ts", import.meta.url).pathname,
    ).text();
    expect(source).toContain('partials: "1"');
    expect(fake.watches).toHaveLength(1);
  });

  test("a partial replaces the last in place, keeping where the block began, and the finished block replaces it", async () => {
    const { app, fake } = await watching();
    fake.watch.send(liveActivity({ id: "activity:1", importId: "imp_1" }));
    fake.watch.send(partial("activity:2", "ses:msg_a:0", "Reading"));
    fake.watch.send(partial("activity:4", "ses:msg_a:0", "Reading the policy"));
    expect(shown(app)).toEqual([
      "activity:1 finished ",
      "activity:2 partial Reading the policy",
    ]);
    fake.watch.send(
      block("activity:6", "ses:msg_a:0", "Reading the policy page."),
    );
    expect(shown(app)).toEqual([
      "activity:1 finished ",
      "activity:6 finished Reading the policy page.",
    ]);
    // A partial after its finished block is a late frame: the block is done.
    fake.watch.send(partial("activity:7", "ses:msg_a:0", "Reading"));
    expect(shown(app)).toEqual([
      "activity:1 finished ",
      "activity:6 finished Reading the policy page.",
    ]);
  });

  test("a partial's id is never remembered as shown: an item with that id later is still drawn", async () => {
    const { app, fake } = await watching();
    fake.watch.send(partial("activity:3", "ses:msg_a:0", "Draft"));
    // The finished block, then an unrelated item under the id the partial had — a restarted
    // server's publish order starts again at zero.
    fake.watch.send(block("activity:5", "ses:msg_a:0", "Draft done."));
    fake.watch.send(liveActivity({ id: "activity:3", importId: "imp_1" }));
    expect(app.liveItems.map((item) => item.id)).toEqual([
      "activity:5",
      "activity:3",
    ]);
    // And two thousand partials do not push a record's id out of the dedupe memory.
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    for (let n = 0; n < App.LIVE_IDS_KEPT + 10; n += 1) {
      fake.watch.send(
        partial(`activity:${String(100 + n)}`, "ses:msg_b:0", `x${String(n)}`),
      );
    }
    fake.watch.send(liveItem({ id: "record:e1", sequence: 1 }));
    expect(
      app.liveItems.filter((item) => item.id === "record:e1"),
    ).toHaveLength(1);
  });

  test("a reconnect drops every partial, and keeps the finished blocks", async () => {
    const { app, fake, clock } = await watching();
    fake.watch.send(block("activity:1", "ses:msg_a:0", "Done before."));
    fake.watch.send(partial("activity:2", "ses:msg_b:0", "Half a"));
    fake.watch.close({ _tag: "failed", detail: "network" });
    clock.fire();
    expect(fake.watches).toHaveLength(2);
    expect(shown(app)).toEqual(["activity:1 finished Done before."]);
  });

  test("a block of a newer model call drops an older call's partial in the same session, not another session's", async () => {
    const { app, fake } = await watching();
    // A retried API call: the first attempt's block never finishes.
    fake.watch.send(partial("activity:1", "ses:msg_a:0", "First try"));
    // A goal agent's session on the same target: another subject's calls end nothing here.
    fake.watch.send(
      partial("activity:2", "other:msg_x:0", "Another session", {
        importId: null,
        goalId: "goal_1",
      }),
    );
    fake.watch.send(partial("activity:3", "ses:msg_b:0", "Second try"));
    expect(shown(app)).toEqual([
      "activity:2 partial Another session",
      "activity:3 partial Second try",
    ]);
  });

  test("U5 review: a call is the server's `blockCall`, so a block naming none ends nothing", async () => {
    const { app, fake } = await watching();
    fake.watch.send(partial("activity:1", "ses:msg_a:0", "First try"));
    // Block ids alike, but the server named no call for this one: nothing is parsed.
    const unnamed = withoutCall(block("activity:2", "ses:msg_b:0", "Unnamed"));
    fake.watch.send(unnamed);
    expect(shown(app)).toEqual([
      "activity:1 partial First try",
      "activity:2 finished Unnamed",
    ]);
    // Same call by the server's word, whatever the ids look like: no partial is dropped.
    fake.watch.send(
      partial("activity:3", "ses:zzz", "Same call", { blockCall: "ses:msg_a" }),
    );
    expect(shown(app)).toContain("activity:1 partial First try");
  });

  test("U5 review: GLM after a reload — a finished thought with no partial here goes above its call's reply", async () => {
    const { app, fake } = await watching();
    // The reload dropped the thought's partial; the reply of the same call streams on.
    fake.watch.send(partial("activity:5", "ses:msg_1:text:0", "The answer"));
    fake.watch.send(block("activity:6", "ses:msg_1:text:0", "The answer."));
    fake.watch.send(
      block("activity:7", "ses:msg_1:reasoning:0", "Weighing it", {
        kind: "turn.thinking",
        headline: "Thinking",
      }),
    );
    expect(shown(app)).toEqual([
      "activity:7 finished Weighing it",
      "activity:6 finished The answer.",
    ]);
    // Another call's thought, and a reply with no partial here, still go at the end.
    fake.watch.send(
      block("activity:8", "ses:msg_2:reasoning:0", "Next", {
        kind: "turn.thinking",
        headline: "Thinking",
      }),
    );
    fake.watch.send(block("activity:9", "ses:msg_1:text:1", "More."));
    expect(shown(app).slice(2)).toEqual([
      "activity:8 finished Next",
      "activity:9 finished More.",
    ]);
  });

  test("a thought and its reply on one call: the reply does not drop the thought", async () => {
    const { app, fake } = await watching();
    fake.watch.send(
      partial("activity:1", "ses:msg_1:reasoning:0", "Thinking it over"),
    );
    fake.watch.send(partial("activity:2", "ses:msg_1:text:0", "The answer"));
    fake.watch.send(block("activity:3", "ses:msg_1:text:0", "The answer."));
    expect(shown(app)).toEqual([
      "activity:1 partial Thinking it over",
      "activity:3 finished The answer.",
    ]);
  });
});
