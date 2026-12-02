/** Briefs as files (A10 B1–B8, bug-forge E): reading a file, seeding, labels and the preview. */
import { describe, expect, test } from "bun:test";

import {
  BRIEF_MOMENTS,
  BUILT_IN_BRIEFS,
  briefBodyText,
  briefFileText,
  briefLabel,
  briefPreview,
  briefScenarios,
  briefTemplate,
  storedBriefProblem,
  briefTextHash,
  builtInBrief,
  defaultBriefRevision,
  parseBriefFile,
  render,
  seededBriefText,
  type ParsedBrief,
} from "./index";

const parsed = (file: string, text: string): ParsedBrief => {
  const one = parseBriefFile(file, text);
  if ("problem" in one) throw new Error(one.problem);
  return one;
};

const problem = (text: string): string => {
  const one = parseBriefFile("x.md", text);
  return "problem" in one ? one.problem : "";
};

describe("bit's moments", () => {
  test("twelve, listed by group, each with a label, a sent-when and from → to", () => {
    expect(BRIEF_MOMENTS.map((brief) => `${brief.group}:${brief.id}`)).toEqual([
      "planner:planner-round",
      "planner:planner-notes",
      "planner:challenger-stage",
      "worker:worker-attempt",
      "worker:next-worker-handoff",
      "worker:handoff-summary-request",
      "worker:after-compaction",
      "worker:end-attempt-reminder",
      "goal:answer-question",
      "pause:pause-wind-down-request",
      "pause:resume-after-pause",
      "pause:resumed-session",
    ]);
    for (const brief of BRIEF_MOMENTS) {
      expect(brief.name).not.toBe("");
      expect(brief.sentWhen).not.toBe("");
      expect(brief.fromTo.startsWith("bit → ")).toBe(true);
    }
  });
});

describe("a seeded file", () => {
  test("reads back as bit's text for every moment, rendering exactly as bit's own template", () => {
    for (const brief of BUILT_IN_BRIEFS) {
      const read = parsed(`${brief.id}.md`, seededBriefText(brief));
      expect(read.moment).toBe(brief.id);
      expect(read.unknownVariables).toEqual([]);
      expect(read.comments).toEqual([
        "Seeded by bit. This file is yours: bit never edits it.",
      ]);
      for (const scenario of briefScenarios(brief.id))
        expect(render(read.template, brief, scenario.values)).toBe(
          render(brief.builtIn, brief, scenario.values),
        );
      // What the server sends from the stored body is the same text again.
      for (const scenario of briefScenarios(brief.id))
        expect(
          render(briefTemplate(brief.id, read.body), brief, scenario.values),
        ).toBe(render(brief.builtIn, brief, scenario.values));
    }
  });

  test("its label is default; another wording is edited; the seeded line does not count", () => {
    const brief = builtInBrief("next-worker-handoff")!;
    const seeded = seededBriefText(brief);
    const hash = briefTextHash(seeded);
    expect(hash).toBe(defaultBriefRevision(brief.id)!);
    expect(
      briefLabel({ moment: brief.id, textHash: hash, seededRevision: null }),
    ).toBe("default");
    // Without the `# Seeded by bit` line, or with CRLF line ends: still bit's text.
    expect(briefTextHash(briefFileText(brief))).toBe(hash);
    expect(briefTextHash(seeded.replace(/\n/g, "\r\n"))).toBe(hash);
    const edited = seeded.replace("You are the next", "You are now the next");
    expect(
      briefLabel({
        moment: brief.id,
        textHash: briefTextHash(edited),
        seededRevision: null,
      }),
    ).toBe("edited");
    // A file seeded from an older bit text still reads default against its revision.
    expect(
      briefLabel({
        moment: brief.id,
        textHash: briefTextHash(edited),
        seededRevision: briefTextHash(edited),
      }),
    ).toBe("default");
  });

  test("a block is a line of its own in the body", () => {
    const body = briefBodyText(builtInBrief("worker-attempt")!.builtIn);
    expect(body.split("\n").slice(0, 4)).toEqual([
      "{{ B.scope }}",
      "{{ B.data_rule }}",
      "{{ B.folders }}",
      "{{ B.continuation }}",
    ]);
  });
});

describe("a file bit cannot use is not offered, with the reason (A10 B6)", () => {
  const handoff = (body: string) =>
    `---\nbrief: next-worker-handoff\n---\n${body}\n`;
  const builtInBody = briefBodyText(
    builtInBrief("next-worker-handoff")!.builtIn,
  );

  test("no front matter, an unknown moment, a key a brief cannot set, no moment", () => {
    expect(problem("Hello.")).toBe(
      "no front matter: a brief starts with front matter naming its moment",
    );
    expect(problem("---\nbrief: round-wait\n---\nHi")).toBe(
      "unknown moment 'round-wait': a brief names one of bit's 12 moments",
    );
    expect(
      problem("---\nbrief: worker-attempt\nmodel: opus\n---\nHi"),
    ).toContain(
      "the front matter names 'model', which a brief file cannot set",
    );
    expect(problem("---\n# only a comment\n---\nHi")).toBe(
      "no moment: the front matter needs brief: <moment>",
    );
  });

  test("an empty body, a missing variable, a block missing, repeated, unknown or inline, and bit's tag", () => {
    expect(problem(handoff("   "))).toBe(
      "empty body: nothing after the front matter",
    );
    expect(
      problem(
        handoff(builtInBody.replace("{{ V.intent_thesis }}", "the intent")),
      ),
    ).toBe("missing required variable {{ V.intent_thesis }}");
    expect(problem(handoff(builtInBody.replace("{{ B.scope }}", "")))).toBe(
      "locked block {{ B.scope }} missing: a file places each of its moment's blocks exactly once",
    );
    expect(problem(handoff(`${builtInBody}\n{{ B.scope }}`))).toBe(
      "locked block {{ B.scope }} placed twice: a file places each of its moment's blocks exactly once",
    );
    expect(problem(handoff(`${builtInBody}\n{{ B.secrets }}`))).toBe(
      "unknown locked block {{ B.secrets }}: next-worker-handoff's blocks are {{ B.scope }}, {{ B.folders }}, {{ B.data_rule }}",
    );
    expect(problem(handoff(`${builtInBody}\n{{ B.continuation }}`))).toBe(
      "locked block {{ B.continuation }} is not one of next-worker-handoff's, which are {{ B.scope }}, {{ B.folders }}, {{ B.data_rule }}",
    );
    expect(
      problem(
        handoff(builtInBody.replace("{{ B.scope }}", "Scope: {{ B.scope }}")),
      ),
    ).toContain(
      "locked block {{ B.scope }} stands inside a line: a block is alone on its line",
    );
    expect(problem(handoff(`${builtInBody}\n<bit_message kind="x">`))).toBe(
      "spells bit's own tag <bit_message, which only bit writes",
    );
  });

  test("an unknown variable is not an error: it is sent as written, and named for the quiet note", () => {
    const read = parsed(
      "h.md",
      handoff(
        builtInBody.replace("The intent:", "The intent {{ V.intent_thesys }}:"),
      ),
    );
    expect(read.unknownVariables).toEqual(["intent_thesys"]);
    const brief = builtInBrief("next-worker-handoff")!;
    const sent = render(
      read.template,
      brief,
      briefScenarios(brief.id)[0]!.values,
    );
    expect(sent).toContain("The intent {{ V.intent_thesys }}:");
  });

  test("a required placeholder wrapped over two lines is a missing variable, on either side of its name (F5 review 3, L1)", () => {
    const seeded = seededBriefText(builtInBrief("next-worker-handoff")!);
    // The renderer fills a placeholder per line, so a wrapped one is sent as typed: the
    // check must not count it as the variable.
    for (const wrapped of [
      "{{ V.intent_thesis\n}}",
      "{{\nV.intent_thesis }}",
    ]) {
      const text = seeded.replace("{{ V.intent_thesis }}", wrapped);
      expect(text).not.toBe(seeded);
      expect(problem(text)).toContain(
        "missing required variable {{ V.intent_thesis }}",
      );
    }
    // Spaces and tabs inside the braces are still the variable.
    expect(
      problem(
        seeded.replace("{{ V.intent_thesis }}", "{{\tV.intent_thesis  }}"),
      ),
    ).toBe("");
  });

  test("a stored body with a wrapped required placeholder is not the text bit sends: bit's own is (L1)", () => {
    const spec = builtInBrief("next-worker-handoff")!;
    const wrapped = briefBodyText(spec.builtIn).replace(
      "{{ V.intent_thesis }}",
      "{{ V.intent_thesis\n}}",
    );
    // What "the text bit last loaded" could hold from before the check: never sent now.
    expect(briefTemplate("next-worker-handoff", wrapped)).toEqual(spec.builtIn);
    // And bit can say why, in a scan's words (PC review 1, PC-5): the Briefs row reads
    // this, so what it says is sent is what is sent.
    expect(storedBriefProblem("next-worker-handoff", wrapped)).toContain(
      "{{ V.intent_thesis }}",
    );
    expect(
      storedBriefProblem(
        "next-worker-handoff",
        briefBodyText(spec.builtIn).replace(
          "{{ B.scope }}",
          "see {{ B.scope }}",
        ),
      ),
    ).toBe(
      "locked block {{ B.scope }} stands inside a line: a block is alone on its line",
    );
    // Nothing stored, or a body that passes: no problem, and that body is what is sent.
    expect(
      storedBriefProblem("next-worker-handoff", undefined),
    ).toBeUndefined();
    expect(storedBriefProblem("next-worker-handoff", "  ")).toBeUndefined();
    expect(
      storedBriefProblem("next-worker-handoff", briefBodyText(spec.builtIn)),
    ).toBeUndefined();
    // A body the rules accept is still the one sent.
    const reworded = briefBodyText(spec.builtIn).replace(
      "You are the next",
      "You are now the next",
    );
    expect(
      render(briefTemplate("next-worker-handoff", reworded), spec, {
        variables: { intent_thesis: "Q?" },
        blocks: {},
      }),
    ).toContain("You are now the next");
  });

  test("a moment is named in quotes too, and comments are kept for the view", () => {
    const read = parsed(
      "q.md",
      `---\n# mine\nbrief: "end-attempt-reminder"\n---\n\nEnd it now.\n`,
    );
    expect(read.moment).toBe("end-attempt-reminder");
    expect(read.body).toBe("End it now.");
    expect(read.comments).toEqual(["mine"]);
  });
});

describe("what bit sends, with mock data (A10 B5)", () => {
  test("a moved block keeps bit's text where the file puts it; variables are filled", () => {
    const brief = builtInBrief("next-worker-handoff")!;
    const moved = briefBodyText(brief.builtIn)
      .replace("{{ B.data_rule }}", "")
      .replace("The intent:", "{{ B.data_rule }}\nThe intent:");
    const read = parsed(
      "m.md",
      `---\nbrief: next-worker-handoff\n---\n${moved}`,
    );
    const [first] = briefPreview(brief.id, read.template);
    const kinds = first!.segments.map((segment) =>
      segment.kind === "block" ? `B:${segment.block}` : segment.kind,
    );
    expect(kinds.indexOf("B:data_rule")).toBeLessThan(kinds.indexOf("B:scope"));
    expect(
      first!.segments.some(
        (segment) =>
          segment.kind === "variable" && segment.name === "intent_thesis",
      ),
    ).toBe(true);
  });

  test("the reopened session's preview carries bit's first line, outside the file's text", () => {
    const brief = builtInBrief("resumed-session")!;
    const [first] = briefPreview(brief.id, brief.builtIn);
    expect(first!.header).toBe(
      "This session now works as attempt att-32, after attempt att-31.",
    );
    expect(
      first!.segments.map((segment) => segment.text).join(""),
    ).not.toContain("This session now works as");
  });
});
