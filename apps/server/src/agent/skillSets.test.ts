/**
 * The operator's skills as records (findings loop F3): the skills third of the scan over real
 * temp folders and a real target file — the two empty folders bit makes, every reason a skill
 * is not offered, a skill that changes, is renamed and is removed, one name in both roles and
 * one name twice in a role, a folder two targets share, a folder bit cannot read — and that a
 * scan never writes a skill.
 */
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

import type { SkillFolderView } from "@bit/contracts";
import { Effect, Layer, ManagedRuntime } from "effect";

import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { TargetStores } from "../persistence/targetStores";
import { refreshAgents, setAgentFolder } from "./agentSets";
import {
  MAX_SKILL_FILE_BYTES,
  parseSkillFile,
  readSkillFolder,
} from "./skillFiles";
import { reconcileSkillScan } from "./skillScan";
import { skillFolderView } from "./skillSets";

const roots: string[] = [];
/** Every entry under `path` readable and writable again, so a locked one can be removed. */
const unlock = (path: string): void => {
  try {
    chmodSync(path, 0o755);
    for (const name of readdirSync(path)) unlock(join(path, name));
  } catch {
    /* a file, or already gone */
  }
};
afterAll(() => {
  for (const dir of roots) {
    unlock(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

const world = async (targets = ["acme"]) => {
  const root = mkdtempSync(join(tmpdir(), "bit-skill-sets-"));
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
  const folder = join(work, "agent_definitions");
  const skills = join(folder, "skills");
  /** One scan (Agents' Refresh), then what bit holds of the skills. */
  const refresh = (targetId = "acme") =>
    run((fleet, stores) =>
      Effect.andThen(refreshAgents(fleet, stores, targetId), () =>
        skillFolderView(fleet, stores, targetId),
      ),
    );
  const view = (targetId = "acme") =>
    run((fleet, stores) => skillFolderView(fleet, stores, targetId));
  /** Writes `skills/<role>/<folder>/SKILL.md`. */
  const write = (role: string, folderName: string, text: string) => {
    mkdirSync(join(skills, role, folderName), { recursive: true });
    writeFileSync(join(skills, role, folderName, "SKILL.md"), text);
  };
  return { root, work, folder, skills, run, refresh, view, write };
};

/** A skill file's text. */
const skill = (
  name: string,
  role: string,
  body = `# ${name}\n\nDo the thing.`,
  description = `Use when ${name} applies.`,
) =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nagent_role: ${role}\n---\n\n${body}\n`;

/** One record's standing, as one string a failing assertion prints whole. */
const line = (row: SkillFolderView["skills"][number]): string =>
  `${row.role}/${row.folder} ${row.offered ? "offered" : `not offered: ${row.problem ?? ""}`}${row.mark === null ? "" : ` [${row.mark}]`}`;

const lines = (view: SkillFolderView): string[] => view.skills.map(line);

/** Every file under `path`, relative, sorted: what a scan must leave exactly as it was. */
const tree = (path: string, prefix = ""): string[] =>
  readdirSync(path, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? [
            `${prefix}${entry.name}/`,
            ...tree(join(path, entry.name), `${prefix}${entry.name}/`),
          ]
        : [`${prefix}${entry.name}`],
    )
    .sort();

describe("one SKILL.md, as the skill it is or the reason it is not offered", () => {
  test("a file with name, description and agent_role, in its own folder, is offered", () => {
    const read = parseSkillFile(
      "worker",
      "race-window",
      skill("race-window", "worker"),
    );
    expect(read.problem).toBeNull();
    expect(read.name).toBe("race-window");
    expect(read.description).toBe("Use when race-window applies.");
    expect(read.body).toBe("# race-window\n\nDo the thing.");
  });

  test("a folded description is one line; keys bit does not read are ignored", () => {
    const read = parseSkillFile(
      "planner",
      "pick",
      "---\nname: pick\ndescription: >\n  Use when choosing\n  the next thesis.\nagent_role: planner\nlicense: MIT\nallowed-tools: Bash\n---\nBody.\n",
    );
    expect(read.problem).toBeNull();
    expect(read.description).toBe("Use when choosing the next thesis.");
  });

  test.each([
    ["no front matter", "Just text.\n", "no front matter"],
    [
      "front matter that is not YAML",
      "---\nname: [unclosed\n---\nBody\n",
      "the front matter is not valid YAML",
    ],
    [
      // Found live: "Use when X: do Y" is the natural way to write a description.
      "a description with a colon and no quotes",
      "---\nname: the-folder\ndescription: Use before create_exploration_intent: how to word it.\nagent_role: worker\n---\nBody\n",
      "): put a value that contains a colon in double quotes",
    ],
    [
      "front matter that is a list",
      "---\n- a\n- b\n---\nBody\n",
      "the front matter is not a set of keys",
    ],
    [
      "no name",
      "---\ndescription: d\nagent_role: worker\n---\nBody\n",
      "no name: front matter needs name, description and agent_role",
    ],
    [
      // F3 review 1, N2: YAML reads a bare number, so the name is there but is not text.
      "a name YAML reads as a number",
      "---\nname: 123\ndescription: d\nagent_role: worker\n---\nBody\n",
      "name is not text (YAML reads it as a number): put the name in double quotes",
    ],
    [
      "a name YAML reads as a truth value",
      "---\nname: true\ndescription: d\nagent_role: worker\n---\nBody\n",
      "name is not text (YAML reads it as a boolean): put the name in double quotes",
    ],
    [
      "a name with upper case",
      skill("Race-Window", "worker"),
      "name 'Race-Window': a skill's name is lowercase letters, digits and single hyphens, at most 64 characters",
    ],
    [
      "a name with an underscore",
      skill("race_window", "worker"),
      "name 'race_window': a skill's name is lowercase",
    ],
    [
      "a name of 65 characters",
      skill("a".repeat(65), "worker"),
      "at most 64 characters",
    ],
    [
      "no description",
      "---\nname: the-folder\nagent_role: worker\n---\nBody\n",
      "no description: front matter needs name, description and agent_role",
    ],
    [
      "a blank description",
      '---\nname: the-folder\ndescription: "  "\nagent_role: worker\n---\nBody\n',
      "no description",
    ],
    [
      "a description over 1024 characters",
      skill("the-folder", "worker", "Body", "d".repeat(1025)),
      "description is 1025 characters; at most 1024",
    ],
    [
      "no agent_role",
      "---\nname: the-folder\ndescription: d\n---\nBody\n",
      "no agent_role: front matter needs name, description and agent_role",
    ],
    [
      "an agent_role that is neither",
      skill("the-folder", "challenger"),
      "agent_role 'challenger': a skill's agent_role is planner or worker",
    ],
    [
      "an agent_role that disagrees with its folder",
      skill("the-folder", "planner"),
      "agent_role is planner, but the skill is in skills/worker/: move its folder to skills/planner/ or change agent_role",
    ],
    [
      "a name that differs from its folder",
      skill("another-name", "worker"),
      "name 'another-name' differs from its folder 'the-folder': a skill's folder is named after it",
    ],
    [
      "an empty body",
      "---\nname: the-folder\ndescription: d\nagent_role: worker\n---\n\n  \n",
      "the body is empty: it is the skill's text",
    ],
  ] as const)("%s is not offered, and says why", (_label, text, words) => {
    const read = parseSkillFile("worker", "the-folder", text);
    expect(read.problem ?? "offered").toContain(words);
    // Never rendered: a skill that is not offered holds no body, but keeps its file's text.
    expect(read.body).toBe("");
    expect(read.text).toBe(text);
  });

  test("a name one of bit's own skills uses is not offered", () => {
    const read = parseSkillFile(
      "planner",
      "closing-a-draft",
      skill("closing-a-draft", "planner"),
      new Set(["closing-a-draft"]),
    );
    expect(read.problem).toBe(
      "'closing-a-draft' is the name of one of bit's own skills: give this one another name",
    );
  });
});

describe("reading skills/", () => {
  test("a folder with no SKILL.md, one too large and one bit cannot read are listed with why; files and dot-folders are not skills", async () => {
    const at = await world();
    at.write("worker", "fine", skill("fine", "worker"));
    mkdirSync(join(at.skills, "worker", "empty-folder"), { recursive: true });
    at.write(
      "worker",
      "huge",
      `${skill("huge", "worker")}${"x".repeat(MAX_SKILL_FILE_BYTES)}`,
    );
    at.write("worker", "locked", skill("locked", "worker"));
    chmodSync(join(at.skills, "worker", "locked", "SKILL.md"), 0o000);
    mkdirSync(join(at.skills, "worker", "is-a-folder", "SKILL.md"), {
      recursive: true,
    });
    // Not skills: a file beside the folders, a dot-folder, and a file inside a skill.
    writeFileSync(join(at.skills, "worker", "README.md"), "notes");
    mkdirSync(join(at.skills, "worker", ".git"), { recursive: true });
    writeFileSync(join(at.skills, "worker", "fine", "notes.txt"), "extra");
    const read = readSkillFolder(at.skills);
    if (read._tag !== "read") throw new Error(read.detail);
    expect(
      read.skills.map((each) => `${each.folder}: ${each.problem ?? "offered"}`),
    ).toEqual([
      "empty-folder: the folder holds no SKILL.md",
      "fine: offered",
      `huge: SKILL.md is ${String(skill("huge", "worker").length + MAX_SKILL_FILE_BYTES)} bytes; at most ${String(MAX_SKILL_FILE_BYTES)}`,
      "is-a-folder: SKILL.md is not a file",
      "locked: SKILL.md could not be read (EACCES)",
    ]);
  });

  test("one name in both roles is two skills; a copy naming another folder's skill is the duplicate, and that skill stays offered (F3 review 1, L2)", async () => {
    const at = await world();
    at.write("planner", "shared-name", skill("shared-name", "planner"));
    at.write("worker", "shared-name", skill("shared-name", "worker"));
    at.write("worker", "twice", skill("twice", "worker"));
    at.write("worker", "twice-copy", skill("twice", "worker"));
    // A broken copy: it names `twice` and has no description. Still only the duplicate.
    at.write(
      "worker",
      "twice-broken",
      "---\nname: twice\nagent_role: worker\n---\nbody",
    );
    // Two folders naming a skill no folder is named after: neither is offered.
    at.write("worker", "orphan-a", skill("orphan", "worker"));
    at.write("worker", "orphan-b", skill("orphan", "worker"));
    const read = readSkillFolder(at.skills);
    if (read._tag !== "read") throw new Error(read.detail);
    expect(
      read.skills.map(
        (each) => `${each.role}/${each.folder}: ${each.problem ?? "offered"}`,
      ),
    ).toEqual([
      "planner/shared-name: offered",
      "worker/orphan-a: name 'orphan' differs from its folder 'orphan-a': a skill's folder is named after it",
      "worker/orphan-b: name 'orphan' differs from its folder 'orphan-b': a skill's folder is named after it",
      "worker/shared-name: offered",
      "worker/twice: offered",
      "worker/twice-broken: duplicate name 'twice': skills/worker/twice is that skill. Give this one its folder's name, 'twice-broken', or remove it.",
      "worker/twice-copy: duplicate name 'twice': skills/worker/twice is that skill. Give this one its folder's name, 'twice-copy', or remove it.",
    ]);
    expect(read.skills.find((each) => each.folder === "twice")?.body).not.toBe(
      "",
    );
    expect(read.skills.find((each) => each.folder === "twice-copy")?.body).toBe(
      "",
    );
  });

  test("a relative path, and a role folder bit cannot list, are unreadable; a missing role folder holds none", async () => {
    const at = await world();
    expect(readSkillFolder("skills")._tag).toBe("unreadable");
    expect(readSkillFolder(at.skills)).toEqual({ _tag: "read", skills: [] });
    mkdirSync(join(at.skills, "planner"), { recursive: true });
    writeFileSync(join(at.skills, "worker"), "a file where the folder goes");
    const read = readSkillFolder(at.skills);
    expect(read._tag).toBe("unreadable");
    if (read._tag === "unreadable")
      expect(read.detail).toContain("could not be read (ENOTDIR)");
  });
});

describe("the scan's records", () => {
  test("pure: new the first time, changed when the text or the standing moves, and the gone are counted", () => {
    const read = (
      folder: string,
      text: string,
      problem: string | null = null,
    ) => ({
      role: "worker" as const,
      folder,
      name: folder,
      description: "d",
      body: problem === null ? text : "",
      text,
      problem,
    });
    const first = reconcileSkillScan({
      previous: [],
      read: [read("a", "A1"), read("b", "B1"), read("c", "C1")],
      now: 10,
    });
    expect(first.gone).toBe(0);
    expect(
      first.skills.map((each) => [each.folder, each.mark, each.loadedAt]),
    ).toEqual([
      ["a", "new", 10],
      ["b", "new", 10],
      ["c", "new", 10],
    ]);
    const second = reconcileSkillScan({
      previous: first.skills,
      read: [read("a", "A1"), read("b", "B2"), read("d", "D1")],
      now: 20,
    });
    expect(second.gone).toBe(1);
    expect(
      second.skills.map((each) => [each.folder, each.mark, each.loadedAt]),
    ).toEqual([
      ["a", null, 10],
      ["b", "changed", 20],
      ["d", "new", 20],
    ]);
    // The same text, now refused (another folder took its name): its standing changed.
    const third = reconcileSkillScan({
      previous: second.skills,
      read: [
        read("a", "A1", "duplicate name"),
        read("b", "B2"),
        read("d", "D1"),
      ],
      now: 30,
    });
    expect(third.skills.map((each) => [each.folder, each.mark])).toEqual([
      ["a", "changed"],
      ["b", null],
      ["d", null],
    ]);
  });

  test("the first scan makes the two empty folders and nothing else; an empty folder holds no skill", async () => {
    const at = await world();
    const view = await at.refresh();
    expect(tree(at.skills)).toEqual(["planner/", "worker/"]);
    expect(view.skillsFolder).toBe(at.skills);
    expect(view.skills).toEqual([]);
    expect(view.summary).toEqual({
      new: 0,
      changed: 0,
      gone: 0,
      notOffered: 0,
    });
    expect(view.error).toBeNull();
    expect(view.loadedAt).not.toBeNull();
  });

  test("a scan reads each skill into its record and never writes one: offered, or not offered with the reason and the file's text", async () => {
    const at = await world();
    at.write("planner", "pick-a-thesis", skill("pick-a-thesis", "planner"));
    at.write("worker", "race-window", skill("race-window", "worker"));
    at.write("worker", "wrong-role", skill("wrong-role", "planner"));
    at.write("worker", "closing-a-draft", skill("closing-a-draft", "worker"));
    const before = tree(at.skills);
    const bytes = readFileSync(
      join(at.skills, "worker", "race-window", "SKILL.md"),
      "utf8",
    );
    const view = await at.refresh();
    expect(lines(view)).toEqual([
      "planner/pick-a-thesis offered [new]",
      "worker/closing-a-draft not offered: 'closing-a-draft' is the name of one of bit's own skills: give this one another name [new]",
      "worker/race-window offered [new]",
      "worker/wrong-role not offered: agent_role is planner, but the skill is in skills/worker/: move its folder to skills/planner/ or change agent_role [new]",
    ]);
    expect(view.summary).toEqual({
      new: 4,
      changed: 0,
      gone: 0,
      notOffered: 2,
    });
    const offered = view.skills.find((each) => each.folder === "race-window");
    expect(offered?.name).toBe("race-window");
    expect(offered?.description).toBe("Use when race-window applies.");
    expect(offered?.fileText).toBe(bytes);
    // What a later tab previews of a refused file is the file itself.
    expect(
      view.skills.find((each) => each.folder === "wrong-role")?.fileText,
    ).toBe(skill("wrong-role", "planner"));
    // The scan seeded agents/ and briefs/ beside it, and left skills/ exactly as it was.
    expect(tree(at.skills)).toEqual(before);
    expect(tree(at.folder).some((path) => path.startsWith("agents/"))).toBe(
      true,
    );
    expect(
      readFileSync(
        join(at.skills, "worker", "race-window", "SKILL.md"),
        "utf8",
      ),
    ).toBe(bytes);
    // The marks last one scan.
    const again = await at.refresh();
    expect(again.summary).toEqual({
      new: 0,
      changed: 0,
      gone: 0,
      notOffered: 2,
    });
    expect(again.skills.map((each) => each.mark)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  test("an edit is changed, a removed folder is gone from the records, a rename is one gone and one new", async () => {
    const at = await world();
    at.write("worker", "race-window", skill("race-window", "worker"));
    at.write("worker", "idor", skill("idor", "worker"));
    at.write("worker", "old-name", skill("old-name", "worker"));
    await at.refresh();

    at.write(
      "worker",
      "race-window",
      skill("race-window", "worker", "Within 5 ms."),
    );
    rmSync(join(at.skills, "worker", "idor"), { recursive: true });
    renameSync(
      join(at.skills, "worker", "old-name"),
      join(at.skills, "worker", "new-name"),
    );
    at.write("worker", "new-name", skill("new-name", "worker"));
    const view = await at.refresh();
    expect(lines(view)).toEqual([
      "worker/new-name offered [new]",
      "worker/race-window offered [changed]",
    ]);
    // idor and old-name left: no record, no "file missing" row, only the count.
    expect(view.summary).toEqual({
      new: 1,
      changed: 1,
      gone: 2,
      notOffered: 0,
    });

    // A folder renamed without its file: the name no longer matches, so it is not offered.
    renameSync(
      join(at.skills, "worker", "race-window"),
      join(at.skills, "worker", "race"),
    );
    const renamed = await at.refresh();
    expect(lines(renamed)).toEqual([
      "worker/new-name offered",
      "worker/race not offered: name 'race-window' differs from its folder 'race': a skill's folder is named after it [new]",
    ]);
    expect(renamed.summary).toEqual({
      new: 1,
      changed: 0,
      gone: 1,
      notOffered: 1,
    });
  });

  test("a skills folder bit cannot read keeps the records it had and says why; once readable it is read again", async () => {
    const at = await world();
    at.write("worker", "race-window", skill("race-window", "worker"));
    const first = await at.refresh();
    chmodSync(join(at.skills, "worker"), 0o000);
    const blocked = await at.refresh();
    expect(blocked.error).toContain("could not be read (EACCES)");
    expect(lines(blocked)).toEqual(["worker/race-window offered [new]"]);
    expect(blocked.loadedAt).toBe(first.loadedAt);
    chmodSync(join(at.skills, "worker"), 0o755);
    const back = await at.refresh();
    expect(back.error).toBeNull();
    expect(lines(back)).toEqual(["worker/race-window offered"]);
  });

  test("a folder two targets share: each holds its own records of the same files, and neither scan writes them", async () => {
    const at = await world(["acme", "globex"]);
    at.write("worker", "race-window", skill("race-window", "worker"));
    at.write("planner", "pick-a-thesis", skill("pick-a-thesis", "planner"));
    await at.refresh("acme");
    await at.run((fleet, stores) =>
      setAgentFolder(fleet, stores, "globex", at.folder),
    );
    const before = tree(at.skills);
    const acme = await at.view("acme");
    const globex = await at.view("globex");
    expect(lines(globex)).toEqual([
      "planner/pick-a-thesis offered [new]",
      "worker/race-window offered [new]",
    ]);
    expect(globex.skillsFolder).toBe(at.skills);
    expect(lines(acme)).toEqual(lines(globex));
    // One target's scan after the file is gone leaves the other's records alone.
    rmSync(join(at.skills, "worker", "race-window"), { recursive: true });
    const scanned = await at.refresh("globex");
    expect(lines(scanned)).toEqual(["planner/pick-a-thesis offered"]);
    expect(scanned.summary.gone).toBe(1);
    expect(lines(await at.view("acme"))).toEqual([
      "planner/pick-a-thesis offered [new]",
      "worker/race-window offered [new]",
    ]);
    expect(before).toContain("worker/race-window/SKILL.md");
    expect(
      existsSync(join(at.skills, "planner", "pick-a-thesis", "SKILL.md")),
    ).toBe(true);
  });
});
