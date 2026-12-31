/**
 * Agent definition files (goal port slice F): what a file must hold to be offered, how a
 * folder is read, and that seeding never writes into a folder that is already there.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILT_IN_AGENTS } from "@bit/prompts";

import {
  agentFileText,
  defaultAgentFolder,
  parseAgentFile,
  readAgentFolder,
  seedAgentFolder,
  writeNewAgentFiles,
} from "./agentFiles";

const roots: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "bit-agent-files-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const BOM = String.fromCharCode(0xfeff);

const front = (lines: readonly string[], body = "You test things.") =>
  `---\n${lines.join("\n")}\n---\n\n${body}\n`;

describe("one file", () => {
  test("front matter name, role and description, and the body as the persona", () => {
    const parsed = parseAgentFile(
      "racer.md",
      front(
        [
          "name: racer",
          "role: worker",
          "description: >",
          "  Races two",
          "  requests.",
        ],
        "RACER: send everything twice.",
      ),
    );
    expect(parsed).toEqual({
      name: "racer",
      role: "worker",
      description: "Races two requests.",
      persona: "RACER: send everything twice.",
      file: "racer.md",
      text: front(
        [
          "name: racer",
          "role: worker",
          "description: >",
          "  Races two",
          "  requests.",
        ],
        "RACER: send everything twice.",
      ),
    });
  });

  test("a BOM and CRLF line ends are read like any file", () => {
    const parsed = parseAgentFile(
      "w.md",
      `${BOM}---\r\nname: w\r\nrole: worker\r\ndescription: d\r\n---\r\n\r\nP\r\n`,
    );
    expect("problem" in parsed).toBe(false);
  });

  for (const [why, text, words] of [
    ["no front matter", "just a persona", "no front matter"],
    [
      "a role bit does not have",
      front(["name: x", "role: hacker", "description: d"]),
      "role 'hacker': a role is importer, goal, main, challenger, worker, triager, report_reviewer, main_evaluator, worker_evaluator or butler",
    ],
    [
      "no role",
      front(["name: x", "description: d"]),
      "no role: front matter needs name, role and description",
    ],
    [
      "a name that is not a name",
      front(["name: Big Racer", "role: worker", "description: d"]),
      "name 'Big Racer'",
    ],
    [
      "no description",
      front(["name: x", "role: worker"]),
      "no description: front matter needs name, role and description",
    ],
    [
      "a model",
      front(["name: x", "role: worker", "description: d", "model: gpt"]),
      "'model'",
    ],
    [
      "tools",
      front(["name: x", "role: worker", "description: d", "tools: [Bash]"]),
      "'tools'",
    ],
    [
      "an empty persona",
      front(["name: x", "role: worker", "description: d"], ""),
      "the body is empty",
    ],
    [
      "front matter that is not YAML",
      "---\nname: [x\n---\n\nP\n",
      "not valid YAML",
    ],
    [
      "a description over the limit",
      front(["name: x", "role: worker", `description: ${"d".repeat(301)}`]),
      "at most 300",
    ],
  ] as const) {
    test(`is refused with ${why}, saying why`, () => {
      const parsed = parseAgentFile("x.md", text);
      expect("problem" in parsed && parsed.problem).toContain(words);
    });
  }
});

describe("a folder", () => {
  test("offers its agents, lists every file that is not one with why, and offers no agent whose name another file has", () => {
    const dir = scratch();
    writeFileSync(
      join(dir, "a.md"),
      front(["name: alpha", "role: worker", "description: A."]),
    );
    writeFileSync(
      join(dir, "b.md"),
      front(["name: beta", "role: hacker", "description: B."]),
    );
    writeFileSync(
      join(dir, "c1.md"),
      front(["name: twin", "role: challenger", "description: C."]),
    );
    writeFileSync(
      join(dir, "c2.md"),
      front(["name: twin", "role: challenger", "description: C."]),
    );
    writeFileSync(join(dir, "notes.txt"), "not read");
    mkdirSync(join(dir, "sub.md"));
    const read = readAgentFolder(dir);
    expect(read._tag).toBe("read");
    if (read._tag !== "read") return;
    expect(read.agents.map((agent) => agent.name)).toEqual(["alpha"]);
    expect(read.problems.map((problem) => problem.file)).toEqual([
      "b.md",
      "c1.md",
      "c2.md",
    ]);
    // A duplicate names the other file, and both are held back (A10 T7).
    expect(read.problems.map((problem) => problem.problem).slice(1)).toEqual([
      "duplicate name 'twin': c2.md claims it too. Neither is offered until one changes.",
      "duplicate name 'twin': c1.md claims it too.",
    ]);
    expect([...read.claimed.entries()]).toEqual([["twin", ["c1.md", "c2.md"]]]);
    expect(read.markdownFiles).toBe(4);
  });

  test("a folder that is missing, a file, or a relative path reads nothing and says why", () => {
    const dir = scratch();
    writeFileSync(join(dir, "file"), "x");
    expect(readAgentFolder(join(dir, "nope"))).toEqual({
      _tag: "unreadable",
      detail: `'${join(dir, "nope")}' does not exist`,
    });
    expect(readAgentFolder(join(dir, "file"))._tag).toBe("unreadable");
    expect(readAgentFolder("relative/dir")._tag).toBe("unreadable");
  });

  test("bit's seeded files read back as bit's agents", () => {
    const dir = join(scratch(), "agent_definitions");
    seedAgentFolder(
      dir,
      BUILT_IN_AGENTS.map((agent) => ({
        file: `${agent.name}.md`,
        text: agentFileText(agent, ["a comment"]),
      })),
    );
    const read = readAgentFolder(dir);
    expect(read._tag === "read" && read.problems).toEqual([]);
    expect(
      read._tag === "read" &&
        read.agents.map(({ name, role, description, persona }) => ({
          name,
          role,
          description,
          persona,
        })),
    ).toEqual(
      // In the order of their files' names.
      [...BUILT_IN_AGENTS].sort((a, b) =>
        `${a.name}.md` < `${b.name}.md` ? -1 : 1,
      ),
    );
  });
});

describe("seeding", () => {
  test("writes only into a folder with no .md file, made if missing; one holding any .md file is left as it is", () => {
    const made = join(scratch(), "agent_definitions", "agents");
    expect(seedAgentFolder(made, [{ file: "w.md", text: "seeded" }])).toEqual([
      "w.md",
    ]);
    expect(readFileSync(join(made, "w.md"), "utf8")).toBe("seeded");
    writeFileSync(join(made, "w.md"), "the operator's");
    expect(seedAgentFolder(made, [{ file: "w.md", text: "again" }])).toEqual(
      [],
    );
    expect(readFileSync(join(made, "w.md"), "utf8")).toBe("the operator's");
    // An existing folder with no .md file (only notes) is seeded, notes kept.
    const notes = join(scratch(), "agents");
    mkdirSync(notes);
    writeFileSync(join(notes, "README.txt"), "notes");
    expect(seedAgentFolder(notes, [{ file: "w.md", text: "seeded" }])).toEqual([
      "w.md",
    ]);
    expect(readdirSync(notes).sort()).toEqual(["README.txt", "w.md"]);
  });

  test("a seed never overwrites a file: each is written exclusively, so one that appears meanwhile is kept (fix 1, L3 R03)", () => {
    const folder = join(scratch(), "agents");
    // The same file twice in one seed stands in for a file another process wrote between the
    // folder's listing and the write: the second write must find it taken and leave it.
    const written = seedAgentFolder(folder, [
      { file: "worker.md", text: "FIRST" },
      { file: "worker.md", text: "SECOND" },
    ]);
    expect(written).toEqual(["worker.md"]);
    expect(readFileSync(join(folder, "worker.md"), "utf8")).toBe("FIRST");
  });

  test("a copy written beside a taken file has a name of its own, so neither file is refused as a duplicate (fix 1, F review L2)", () => {
    const dir = scratch();
    const file = (name: string, persona: string) =>
      `---\nname: ${name}\nrole: worker\ndescription: "d"\n---\n\n${persona}\n`;
    writeFileSync(join(dir, "worker-race.md"), file("worker-race", "MINE"));
    writeFileSync(
      join(dir, "worker-race.from-bit-1.md"),
      file("worker-race-from-bit-1", "EARLIER"),
    );
    expect(
      writeNewAgentFiles(dir, [
        { file: "worker-race.md", text: file("worker-race", "FROM BIT") },
        { file: "notes.txt", text: "name: not an agent" },
      ]),
    ).toEqual(["worker-race.from-bit-2.md", "notes.txt"]);
    writeNewAgentFiles(dir, [{ file: "notes.txt", text: "name: kept" }]);
    // A text file is copied as it is.
    expect(readFileSync(join(dir, "notes.from-bit-1.txt"), "utf8")).toBe(
      "name: kept",
    );
    const read = readAgentFolder(dir);
    expect(read._tag === "read" && read.problems).toEqual([]);
    const agents = read._tag === "read" ? read.agents : [];
    expect(
      agents.map((agent) => `${agent.name}:${agent.persona}`).sort(),
    ).toEqual([
      "worker-race-from-bit-1:EARLIER",
      "worker-race-from-bit-2:FROM BIT",
      "worker-race:MINE",
    ]);
    // A long name is shortened to fit, never past the name rule.
    const long = "w".repeat(64);
    writeFileSync(join(dir, `${long}.md`), file(long, "LONG"));
    writeNewAgentFiles(dir, [{ file: `${long}.md`, text: file(long, "COPY") }]);
    const again = readAgentFolder(dir);
    expect(again._tag === "read" && again.problems).toEqual([]);
  });

  test("the retired editor's files never replace one: a taken name is written beside it", () => {
    const dir = scratch();
    writeFileSync(join(dir, "worker-race.md"), "the operator's");
    expect(
      writeNewAgentFiles(dir, [
        { file: "worker-race.md", text: "from bit" },
        { file: "fresh.md", text: "new" },
      ]),
    ).toEqual(["worker-race.from-bit-1.md", "fresh.md"]);
    expect(readFileSync(join(dir, "worker-race.md"), "utf8")).toBe(
      "the operator's",
    );
    expect(readdirSync(dir).sort()).toEqual([
      "fresh.md",
      "worker-race.from-bit-1.md",
      "worker-race.md",
    ]);
  });

  test("the default folder is the workspace's, else the target's data folder's", () => {
    expect(
      defaultAgentFolder({
        workspacePath: "/w/acme",
        dataDirectory: "/d/t/acme",
      }),
    ).toBe("/w/acme/agent_definitions");
    expect(
      defaultAgentFolder({
        workspacePath: undefined,
        dataDirectory: "/d/t/acme",
      }),
    ).toBe("/d/t/acme/agent_definitions");
  });
});
