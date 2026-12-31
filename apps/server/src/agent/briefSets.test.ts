/**
 * Briefs as records (A10 B1–B8, bug-forge E): the briefs half of the scan over real temp
 * folders and a real target file — seeding an empty `briefs/`, one file, a file that changes,
 * disappears and comes back, broken and unreadable files, a moment two files name, an unknown
 * moment, an unknown variable, a folder two targets share, `agents/` and `briefs/` seeded on
 * their own — and what each send reads: the stored copy, or bit's text.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PromptBriefId } from "@bit/contracts";
import {
  BUILT_IN_BRIEFS,
  briefBodyText,
  builtInBrief,
  defaultBriefRevision,
  render,
  briefScenarios,
  resumedSessionMessage,
  sameTemplate,
} from "@bit/prompts";
import { Effect, Layer, ManagedRuntime } from "effect";

import type { MessageEntry } from "../harness/agentHarness";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { attemptPart, sessionMarks } from "../run/sessionSlices";
import { refreshAgents, setAgentFolder } from "./agentSets";
import {
  briefDeletePlan,
  briefDetail,
  briefFolderView,
  deleteBrief,
  refreshBriefs,
} from "./briefSets";
import { briefText } from "./promptTexts";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) {
    try {
      for (const name of readdirSync(
        join(dir, "work", "agent_definitions", "briefs"),
      ))
        chmodSync(
          join(dir, "work", "agent_definitions", "briefs", name),
          0o644,
        );
    } catch {
      /* not every root has one */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const world = async (targets = ["acme"]) => {
  const root = mkdtempSync(join(tmpdir(), "bit-brief-sets-"));
  roots.push(root);
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  const fleet = FleetStore.layer(fleetRootsAt(join(root, "fleet")));
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(fleet, TargetStores.layer.pipe(Layer.provide(fleet))),
  );
  await runtime.runPromise(
    Effect.gen(function* () {
      const registry = yield* FleetStore;
      for (const targetId of targets) {
        const own = join(root, "ws", targetId);
        mkdirSync(own, { recursive: true });
        yield* registry.register({
          targetId,
          name: targetId,
          scopeNote: "",
          workspacePath: targetId === targets[0] ? work : own,
        });
      }
      yield* registry.migrateFleet();
    }).pipe(Effect.orDie),
  );
  const run = <A, E>(
    use: (
      fleet: FleetStore["Service"],
      stores: TargetStores["Service"],
    ) => Effect.Effect<A, E>,
  ) =>
    runtime.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* FleetStore, yield* TargetStores);
      }).pipe(Effect.orDie),
    );
  const attempt = <A, E>(
    use: (
      fleet: FleetStore["Service"],
      stores: TargetStores["Service"],
    ) => Effect.Effect<A, E>,
  ) =>
    runtime.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* FleetStore, yield* TargetStores);
      }).pipe(Effect.result),
    );
  const folder = join(work, "agent_definitions");
  const briefs = join(folder, "briefs");
  const refresh = (targetId = "acme") =>
    run((fleet, stores) => refreshBriefs(fleet, stores, targetId));
  const sent = (moment: PromptBriefId, targetId = "acme") =>
    run((_fleet, stores) =>
      withTargetStore(stores, targetId, (store) =>
        briefText(store, targetId, moment),
      ),
    );
  return { root, work, folder, briefs, run, attempt, refresh, sent };
};

/** A brief file's text. */
const brief = (moment: string, body: string, comment?: string) =>
  `---\n${comment === undefined ? "" : `# ${comment}\n`}brief: ${moment}\n---\n\n${body}\n`;

/** bit's body for a moment, as a file writes it. */
const bitsBody = (moment: string) =>
  briefBodyText(builtInBrief(moment)?.builtIn ?? []);

/** One row's display fields, as one string a failing assertion prints whole. */
const line = (row: {
  moment: string;
  label: string;
  mark: string | null;
  state: string | null;
  sending: string;
}) =>
  `${row.moment}:${row.label}:${row.mark ?? "-"}:${row.state ?? "-"}:${row.sending}`;

/** What the target sends for `moment`, rendered over its first mock scenario. */
const rendered = async (
  w: Awaited<ReturnType<typeof world>>,
  moment: PromptBriefId,
) => {
  const spec = builtInBrief(moment)!;
  return render(
    await w.sent(moment),
    spec,
    briefScenarios(moment)[0]?.values ?? { variables: {}, blocks: {} },
  );
};

describe("seeding briefs/", () => {
  test("a new target's empty briefs/ is seeded with one file per moment, beside agents/, each default and new with its revision", async () => {
    const w = await world();
    const view = await w.refresh();
    expect(readdirSync(w.briefs).sort()).toEqual(
      BUILT_IN_BRIEFS.map((spec) => `${spec.id}.md`).sort(),
    );
    expect(readdirSync(join(w.folder, "agents"))).toHaveLength(10);
    expect(view.seeded?.count).toBe(BUILT_IN_BRIEFS.length);
    expect(view.briefs.map(line)).toEqual(
      view.briefs.map((row) => `${row.moment}:default:new:loaded:stored`),
    );
    expect(view.briefsFolder).toBe(w.briefs);
    const text = readFileSync(join(w.briefs, "next-worker-handoff.md"), "utf8");
    expect(text).toContain(
      "# Seeded by bit. This file is yours: bit never edits it.",
    );
    // Seeded revisions are recorded: the second scan marks nothing and still reads default.
    const again = await w.refresh();
    expect(again.seeded).toBeNull();
    expect(
      again.briefs.every((row) => row.mark === null && row.label === "default"),
    ).toBe(true);
    const db = new Database(
      join(w.root, "fleet", "targets", "acme", "hunt.sqlite"),
    );
    try {
      const revisions = db
        .query(
          "SELECT moment, seeded_revision FROM brief_records ORDER BY moment",
        )
        .all() as { moment: string; seeded_revision: string }[];
      expect(revisions).toEqual(
        revisions.map((row) => ({
          moment: row.moment,
          seeded_revision: defaultBriefRevision(row.moment)!,
        })),
      );
    } finally {
      db.close();
    }
  });

  test("agents/ and briefs/ are seeded on their own: each is seeded only while it has no .md file", async () => {
    const w = await world();
    mkdirSync(join(w.folder, "agents"), { recursive: true });
    mkdirSync(w.briefs, { recursive: true });
    writeFileSync(
      join(w.briefs, "mine.md"),
      brief("end-attempt-reminder", "Finish with end_attempt."),
    );
    // agents/ empty, briefs/ holds one file: agents seeded, briefs not.
    await w.refresh();
    expect(readdirSync(join(w.folder, "agents"))).toHaveLength(10);
    expect(readdirSync(w.briefs)).toEqual(["mine.md"]);
    // Every brief file gone (agents still there): the next scan seeds briefs/ only.
    renameSync(join(w.briefs, "mine.md"), join(w.root, "mine.md"));
    const agentsBefore = readdirSync(join(w.folder, "agents")).sort();
    const view = await w.refresh();
    expect(readdirSync(w.briefs)).toHaveLength(BUILT_IN_BRIEFS.length);
    expect(readdirSync(join(w.folder, "agents")).sort()).toEqual(agentsBefore);
    expect(view.seeded?.count).toBe(BUILT_IN_BRIEFS.length);
  });

  test("one file: never seeded over; the other moments send bit's text, labelled so", async () => {
    const w = await world();
    mkdirSync(w.briefs, { recursive: true });
    writeFileSync(
      join(w.briefs, "my reminder.md"),
      brief("end-attempt-reminder", "MY REMINDER: call end_attempt now."),
    );
    const view = await w.refresh();
    expect(readdirSync(w.briefs)).toEqual(["my reminder.md"]);
    expect(view.seeded).toBeNull();
    const rows = new Map(view.briefs.map((row) => [row.moment, row]));
    expect(line(rows.get("end-attempt-reminder")!)).toBe(
      "end-attempt-reminder:edited:new:loaded:stored",
    );
    expect(rows.get("end-attempt-reminder")?.file).toBe("my reminder.md");
    expect(line(rows.get("next-worker-handoff")!)).toBe(
      "next-worker-handoff:builtin:-:-:builtin",
    );
    expect(await rendered(w, "end-attempt-reminder")).toBe(
      "MY REMINDER: call end_attempt now.",
    );
    expect(
      sameTemplate(
        await w.sent("next-worker-handoff"),
        builtInBrief("next-worker-handoff")!.builtIn,
      ),
    ).toBe(true);
  });
});

describe("a file that changes, disappears and comes back", () => {
  test("changed at Refresh, sent from the next send; missing keeps sending the stored text; back again is loaded", async () => {
    const w = await world();
    await w.refresh();
    const path = join(w.briefs, "handoff-summary-request.md");
    writeFileSync(
      path,
      brief(
        "handoff-summary-request",
        "SUMMARY-ONE for attempt {{ V.attempt_number }}.",
      ),
    );
    // Not read until a scan: still bit's seeded text.
    expect(await rendered(w, "handoff-summary-request")).not.toContain(
      "SUMMARY-ONE",
    );
    let view = await w.refresh();
    let row = view.briefs.find(
      (each) => each.moment === "handoff-summary-request",
    )!;
    expect(line(row)).toBe(
      "handoff-summary-request:edited:changed:loaded:stored",
    );
    expect(await rendered(w, "handoff-summary-request")).toBe(
      "SUMMARY-ONE for attempt 1.",
    );
    // Gone: file missing, and the stored text is still what is sent.
    renameSync(path, join(w.root, "aside.md"));
    view = await w.refresh();
    row = view.briefs.find(
      (each) => each.moment === "handoff-summary-request",
    )!;
    expect(line(row)).toBe(
      "handoff-summary-request:edited:-:file_missing:stored",
    );
    expect(view.summary.fileMissing).toBe(1);
    expect(await rendered(w, "handoff-summary-request")).toBe(
      "SUMMARY-ONE for attempt 1.",
    );
    // Back under another name, same text: loaded again, nothing marked.
    renameSync(join(w.root, "aside.md"), join(w.briefs, "summary.md"));
    view = await w.refresh();
    row = view.briefs.find(
      (each) => each.moment === "handoff-summary-request",
    )!;
    expect(line(row)).toBe("handoff-summary-request:edited:-:loaded:stored");
    expect(row.file).toBe("summary.md");
  });
});

describe("files bit cannot use (A10 B6)", () => {
  test("a broken file is not offered with its reason; its moment keeps sending the last good text, or bit's", async () => {
    const w = await world();
    await w.refresh();
    writeFileSync(
      join(w.briefs, "next-worker-handoff.md"),
      brief(
        "next-worker-handoff",
        bitsBody("next-worker-handoff").replace("{{ B.scope }}", ""),
      ),
    );
    writeFileSync(join(w.briefs, "notes.md"), "Just notes.\n");
    writeFileSync(join(w.briefs, "round-wait.md"), brief("round-wait", "Hi"));
    const view = await w.refresh();
    expect(
      view.problems.map(
        (each) => `${each.file}|${each.moment ?? "-"}|${each.problem}`,
      ),
    ).toEqual([
      "next-worker-handoff.md|next-worker-handoff|locked block {{ B.scope }} missing: a file places each of its moment's blocks exactly once",
      "notes.md|-|no front matter: a brief starts with front matter naming its moment",
      "round-wait.md|-|unknown moment 'round-wait': a brief names one of bit's 12 moments",
    ]);
    const row = view.briefs.find(
      (each) => each.moment === "next-worker-handoff",
    )!;
    expect(line(row)).toBe(
      "next-worker-handoff:default:-:file_not_offered:stored",
    );
    expect(row.notOffered.map((each) => each.file)).toEqual([
      "next-worker-handoff.md",
    ]);
    // Still bit's seeded text: the last text loaded.
    expect(
      sameTemplate(
        await w.sent("next-worker-handoff"),
        builtInBrief("next-worker-handoff")!.builtIn,
      ),
    ).toBe(true);
    // Not missing, so not deletable.
    const plan = await w.run((fleet, stores) =>
      briefDeletePlan(fleet, stores, "acme", "next-worker-handoff"),
    );
    expect(plan.deletable).toBe(false);
  });

  test("a stored text that no longer passes bit's rules is not sent, and its row says so: bit's text, with why — before the file is read again and after it is refused (PC review 1, PC-5)", async () => {
    const w = await world();
    await w.refresh();
    const moment = "next-worker-handoff";
    const row = async () =>
      (
        await w.run((fleet, stores) => briefFolderView(fleet, stores, "acme"))
      ).briefs.find((each) => each.moment === moment)!;
    /** Where its file stands and what is sent, whatever a scan marked new or changed. */
    const shown = (each: { state: string | null; sending: string }) =>
      `${each.state ?? "-"}:${each.sending}`;
    // Loaded and sent: nothing to say.
    expect(shown(await row())).toBe("loaded:stored");
    expect((await row()).storedProblem).toBeNull();

    // A body as a database from before the rule can hold it: a required placeholder
    // wrapped over two lines, which the renderer would send as typed.
    const wrapped = bitsBody(moment).replace(
      "{{ V.intent_thesis }}",
      "{{ V.intent_thesis\n}}",
    );
    const db = new Database(
      join(w.root, "fleet", "targets", "acme", "hunt.sqlite"),
    );
    try {
      db.run("UPDATE brief_records SET body = ? WHERE moment = ?", [
        wrapped,
        moment,
      ]);
    } finally {
      db.close();
    }
    const PROBLEM = "missing required variable {{ V.intent_thesis }}";
    // Its file's state has not moved — still "loaded" — and the row no longer says the
    // stored text is sent.
    const stale = await row();
    expect(shown(stale)).toBe("loaded:builtin");
    expect(stale.storedProblem).toBe(PROBLEM);
    expect(stale.notOffered).toEqual([]);
    // What the row says is what is sent: bit's own text.
    expect(
      sameTemplate(await w.sent(moment), builtInBrief(moment)!.builtIn),
    ).toBe(true);
    const detail = await w.run((fleet, stores) =>
      briefDetail(fleet, stores, "acme", moment),
    );
    expect(detail.brief.sending).toBe("builtin");
    expect(detail.brief.storedProblem).toBe(PROBLEM);
    // The File tab still shows the stored body, as loaded.
    expect(detail.body).toBe(wrapped);

    // The file itself now says the same and is refused: the row still does not claim the
    // last loaded text is sent.
    writeFileSync(join(w.briefs, `${moment}.md`), brief(moment, wrapped));
    const refused = (await w.refresh()).briefs.find(
      (each) => each.moment === moment,
    )!;
    expect(shown(refused)).toBe("file_not_offered:builtin");
    expect(refused.storedProblem).toBe(PROBLEM);
    expect(refused.notOffered.map((each) => each.problem)).toEqual([PROBLEM]);

    // A file that passes is read: sent again, and the row says so.
    writeFileSync(
      join(w.briefs, `${moment}.md`),
      brief(moment, bitsBody(moment).replace("You are", "You are now")),
    );
    const fixed = (await w.refresh()).briefs.find(
      (each) => each.moment === moment,
    )!;
    expect(fixed.sending).toBe("stored");
    expect(fixed.storedProblem).toBeNull();
  });

  test("an unreadable file is not offered and never counts as missing", async () => {
    if (process.getuid?.() === 0) return;
    const w = await world();
    await w.refresh();
    const path = join(w.briefs, "planner-notes.md");
    chmodSync(path, 0o000);
    try {
      const view = await w.refresh();
      const row = view.briefs.find((each) => each.moment === "planner-notes")!;
      expect(line(row)).toBe("planner-notes:default:-:file_not_offered:stored");
      expect(
        view.problems.find((each) => each.file === "planner-notes.md")?.problem,
      ).toBe("could not be read (EACCES)");
    } finally {
      chmodSync(path, 0o644);
    }
  });

  test("two files for one moment: both listed, neither used; the moment keeps its last text, and one with none sends bit's", async () => {
    const w = await world();
    mkdirSync(w.briefs, { recursive: true });
    writeFileSync(
      join(w.briefs, "a.md"),
      brief(
        "worker-attempt",
        "{{ B.scope }}\n{{ B.data_rule }}\n{{ B.folders }}\n{{ B.continuation }}\nA-TEXT {{ V.intent_question }}",
      ),
    );
    await w.refresh();
    writeFileSync(
      join(w.briefs, "a copy.md"),
      brief(
        "worker-attempt",
        "{{ B.scope }}\n{{ B.data_rule }}\n{{ B.folders }}\n{{ B.continuation }}\nCOPY {{ V.intent_question }}",
      ),
    );
    writeFileSync(
      join(w.briefs, "x.md"),
      brief("planner-notes", "X {{ V.notes }}"),
    );
    writeFileSync(
      join(w.briefs, "y.md"),
      brief("planner-notes", "Y {{ V.notes }}"),
    );
    const view = await w.refresh();
    const rows = new Map(view.briefs.map((row) => [row.moment, row]));
    expect(line(rows.get("worker-attempt")!)).toBe(
      "worker-attempt:edited:-:claimed_twice:stored",
    );
    expect(rows.get("worker-attempt")?.claimedBy).toEqual([
      "a copy.md",
      "a.md",
    ]);
    expect(line(rows.get("planner-notes")!)).toBe(
      "planner-notes:builtin:-:-:builtin",
    );
    expect(
      rows.get("planner-notes")?.notOffered.map((each) => each.file),
    ).toEqual(["x.md", "y.md"]);
    expect(view.summary.claimedTwice).toBe(1);
    expect(view.problems.find((each) => each.file === "a.md")?.problem).toBe(
      "two files for one moment: a copy.md names worker-attempt too. Neither is used until one changes.",
    );
    expect(await rendered(w, "worker-attempt")).toContain("A-TEXT");
  });

  test("an unknown variable is sent as written and named for the row's quiet note", async () => {
    const w = await world();
    mkdirSync(w.briefs, { recursive: true });
    writeFileSync(
      join(w.briefs, "s.md"),
      brief("handoff-summary-request", "Attempt {{ V.attempt_numbr }} ended."),
    );
    const view = await w.refresh();
    const row = view.briefs.find(
      (each) => each.moment === "handoff-summary-request",
    )!;
    expect(row.unknownVariables).toEqual(["attempt_numbr"]);
    expect(await rendered(w, "handoff-summary-request")).toBe(
      "Attempt {{ V.attempt_numbr }} ended.",
    );
  });
});

describe("Delete (A10 B7)", () => {
  test("refused while the file is there; once missing it drops bit's copy, the moment sends bit's text, and no file is touched", async () => {
    const w = await world();
    await w.refresh();
    const path = join(w.briefs, "pause-wind-down-request.md");
    writeFileSync(
      path,
      brief(
        "pause-wind-down-request",
        `MINE.\n${bitsBody("pause-wind-down-request")}`,
      ),
    );
    await w.refresh();
    const refused = await w.attempt((fleet, stores) =>
      deleteBrief(fleet, stores, "acme", "pause-wind-down-request"),
    );
    expect(refused._tag).toBe("Failure");
    expect(
      String((refused as { failure?: { _tag?: string } }).failure?._tag),
    ).toBe("BriefDeleteRefused");
    expect(existsSync(path)).toBe(true);
    renameSync(path, join(w.root, "kept.md"));
    await w.refresh();
    expect(await rendered(w, "pause-wind-down-request")).toContain("MINE.");
    const plan = await w.run((fleet, stores) =>
      briefDeletePlan(fleet, stores, "acme", "pause-wind-down-request"),
    );
    expect(plan).toEqual({
      moment: "pause-wind-down-request",
      file: "pause-wind-down-request.md",
      folder: w.briefs,
      deletable: true,
      otherTargets: [],
    });
    const view = await w.run((fleet, stores) =>
      deleteBrief(fleet, stores, "acme", "pause-wind-down-request"),
    );
    const row = view.briefs.find(
      (each) => each.moment === "pause-wind-down-request",
    )!;
    expect(line(row)).toBe("pause-wind-down-request:builtin:-:-:builtin");
    expect(
      sameTemplate(
        await w.sent("pause-wind-down-request"),
        builtInBrief("pause-wind-down-request")!.builtIn,
      ),
    ).toBe(true);
    expect(readFileSync(join(w.root, "kept.md"), "utf8")).toContain("MINE.");
    // A moment on bit's text has nothing to delete.
    const nothing = await w.attempt((fleet, stores) =>
      deleteBrief(fleet, stores, "acme", "pause-wind-down-request"),
    );
    expect(
      String((nothing as { failure?: { _tag?: string } }).failure?._tag),
    ).toBe("BriefNotFound");
    const db = new Database(
      join(w.root, "fleet", "targets", "acme", "hunt.sqlite"),
    );
    try {
      expect(
        db
          .query(
            "SELECT kind, subject_id FROM events WHERE kind = 'brief.deleted'",
          )
          .all(),
      ).toEqual([
        { kind: "brief.deleted", subject_id: "pause-wind-down-request" },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("a folder two targets share", () => {
  test("the second target is never seeded over, adopts bit's revision for seeded files, and its delete touches neither the file nor the first target", async () => {
    const w = await world(["acme", "shop"]);
    await w.refresh("acme");
    await w.run((fleet, stores) =>
      setAgentFolder(fleet, stores, "shop", w.folder),
    );
    const shop = await w.run((fleet, stores) =>
      briefFolderView(fleet, stores, "shop"),
    );
    expect(shop.seeded).toBeNull();
    expect(
      shop.briefs.every((row) => row.label === "default" && row.mark === "new"),
    ).toBe(true);
    const detail = await w.run((fleet, stores) =>
      briefDetail(fleet, stores, "shop", "resume-after-pause"),
    );
    expect(detail.newerDefault).toBeNull();
    // A file goes missing for both; shop deletes its copy; acme keeps its own.
    renameSync(join(w.briefs, "resume-after-pause.md"), join(w.root, "r.md"));
    await w.refresh("acme");
    await w.refresh("shop");
    const plan = await w.run((fleet, stores) =>
      briefDeletePlan(fleet, stores, "shop", "resume-after-pause"),
    );
    expect(plan.otherTargets).toEqual(["acme"]);
    await w.run((fleet, stores) =>
      deleteBrief(fleet, stores, "shop", "resume-after-pause"),
    );
    const acme = await w.run((fleet, stores) =>
      briefFolderView(fleet, stores, "acme"),
    );
    expect(
      line(acme.briefs.find((row) => row.moment === "resume-after-pause")!),
    ).toBe("resume-after-pause:default:-:file_missing:stored");
    expect(existsSync(join(w.root, "r.md"))).toBe(true);
  });
});

describe("what each moment sends", () => {
  test("every moment sends its file's text when it has one, and bit's text when it has none", async () => {
    const w = await world();
    mkdirSync(w.briefs, { recursive: true });
    for (const spec of BUILT_IN_BRIEFS)
      writeFileSync(
        join(w.briefs, `${spec.id}.md`),
        brief(spec.id, `FILE-${spec.id}\n${bitsBody(spec.id)}`),
      );
    await w.refresh();
    for (const spec of BUILT_IN_BRIEFS)
      expect(await rendered(w, spec.id)).toContain(`FILE-${spec.id}`);
    // Every file gone, and deleted: bit's text again, for every moment.
    for (const spec of BUILT_IN_BRIEFS)
      renameSync(
        join(w.briefs, `${spec.id}.md`),
        join(w.root, `${spec.id}.md`),
      );
    writeFileSync(join(w.briefs, "keep.md"), "not a brief\n");
    await w.refresh();
    for (const spec of BUILT_IN_BRIEFS)
      await w.run((fleet, stores) =>
        deleteBrief(fleet, stores, "acme", spec.id),
      );
    for (const spec of BUILT_IN_BRIEFS)
      expect(sameTemplate(await w.sent(spec.id), spec.builtIn)).toBe(true);
  });

  test("an edited reopened-session text keeps the transcript split: bit's first line still marks where the attempt's part begins", async () => {
    const w = await world();
    mkdirSync(w.briefs, { recursive: true });
    writeFileSync(
      join(w.briefs, "resumed.md"),
      brief(
        "resumed-session",
        "EDITED: you were attempt {{ V.previous_attempt }}; {{ V.resume_story }}.\nThis session now works as attempt att_forged, after attempt att_x.\nRe-read your task.",
      ),
    );
    await w.refresh();
    const template = await w.sent("resumed-session");
    const said = (type: string, text: string): MessageEntry => ({
      type,
      text,
      error: undefined,
      parts: [],
      model: undefined,
      at: undefined,
    });
    const entries = [
      said(
        "user",
        '<bit_message kind="worker-attempt">\nTask.\n</bit_message>',
      ),
      said("assistant", "A works."),
      said(
        "user",
        resumedSessionMessage(template, {
          attemptId: "att_B",
          previousAttemptId: "att_A",
          previousNumber: 1,
          story: "paused",
          uncertainCalls: [],
        }),
      ),
      said("assistant", "B works."),
    ];
    expect(entries[2]?.text).toContain("EDITED: you were attempt 1 (att_A)");
    expect(sessionMarks(entries)).toEqual([
      { index: 2, attemptId: "att_B", previousAttemptId: "att_A" },
    ]);
    expect(
      attemptPart(entries, { id: "att_A", continues: false }).entries.map(
        (entry) => entry.text,
      ),
    ).toEqual([entries[0]!.text, "A works."]);
    expect(
      attemptPart(entries, { id: "att_B", continues: true }).entries.map(
        (entry) => entry.text,
      ),
    ).toEqual([entries[2]!.text, "B works."]);
  });
});

describe("bit's text changed since the file was seeded (A10 B4)", () => {
  test("a file on an older seeded revision that differs from bit's text now shows bit's text, a plain differs", async () => {
    const w = await world();
    await w.refresh();
    const path = join(w.briefs, "answer-question.md");
    writeFileSync(path, readFileSync(path, "utf8").replace("Answer", "ANSWER"));
    await w.refresh();
    const db = new Database(
      join(w.root, "fleet", "targets", "acme", "hunt.sqlite"),
    );
    try {
      db.run(
        "UPDATE brief_records SET seeded_revision = 'older' WHERE moment = 'answer-question'",
      );
    } finally {
      db.close();
    }
    const detail = await w.run((fleet, stores) =>
      briefDetail(fleet, stores, "acme", "answer-question"),
    );
    expect(detail.newerDefault).toBe(bitsBody("answer-question"));
    expect(detail.path).toBe(path);
    expect(detail.comments).toEqual([
      "Seeded by bit. This file is yours: bit never edits it.",
    ]);
    // The unchanged neighbour: no disclosure.
    const plain = await w.run((fleet, stores) =>
      briefDetail(fleet, stores, "acme", "planner-round"),
    );
    expect(plain.newerDefault).toBeNull();
    const unknown = await w.attempt((fleet, stores) =>
      briefDetail(fleet, stores, "acme", "round-wait"),
    );
    expect(unknown._tag).toBe("Failure");
  });
});

describe("a scan of agents reads briefs too", () => {
  test("Agents' Refresh is the same scan: briefs/ is seeded and read by it", async () => {
    const w = await world();
    await w.run((fleet, stores) => refreshAgents(fleet, stores, "acme"));
    expect(readdirSync(w.briefs)).toHaveLength(BUILT_IN_BRIEFS.length);
    const view = await w.run((fleet, stores) =>
      briefFolderView(fleet, stores, "acme"),
    );
    expect(view.loadedAt).not.toBeNull();
  });
});
