import { describe, expect, test } from "bun:test";

import {
  BUILT_IN_BRIEFS,
  BUILT_IN_DEFINITIONS,
  MAX_TEMPLATE_CHARS,
  block,
  briefRevision,
  definitionRevision,
  normalise,
  render,
  renderSegments,
  text,
  validate,
  type TemplateSpec,
} from "./index";

const SPEC: TemplateSpec = {
  variables: [
    { name: "thesis", required: true, description: "", mock: "T" },
    { name: "name", required: false, description: "", mock: "N" },
    { name: "rule", required: false, description: "", mock: "", section: true },
  ],
  blocks: [{ id: "scope", label: "Scope", why: "" }],
};

describe("render", () => {
  test("fills declared variables and leaves unknown ones as typed", () => {
    const out = render(
      [text("Test {{ V.thesis }} on {{V.name}} — {{ V.thesys }}")],
      SPEC,
      { variables: { thesis: "X", name: "acme" }, blocks: {} },
    );
    expect(out).toBe("Test X on acme — {{ V.thesys }}");
  });

  test("parts are lines; an absent block leaves no line, a present one is whole lines", () => {
    const template = [text("one\n"), block("scope"), text("two")];
    expect(render(template, SPEC, { variables: {}, blocks: {} })).toBe(
      "one\n\ntwo",
    );
    expect(
      render(template, SPEC, { variables: {}, blocks: { scope: "S1\nS2" } }),
    ).toBe("one\n\nS1\nS2\ntwo");
  });

  test("an empty section alone on its line leaves no line; an empty plain variable stays", () => {
    const template = [text("a\n{{ V.rule }}\n{{ V.name }}\nb")];
    expect(
      render(template, SPEC, { variables: { rule: "", name: "" }, blocks: {} }),
    ).toBe("a\n\nb");
    expect(
      render(template, SPEC, {
        variables: { rule: "R\n", name: "n" },
        blocks: {},
      }),
    ).toBe("a\nR\n\nn\nb");
  });

  test("segments concatenate to the render and say what each piece is", () => {
    const template = [text("x {{ V.thesis }}"), block("scope")];
    const values = { variables: { thesis: "T" }, blocks: { scope: "S" } };
    const segments = renderSegments(template, SPEC, values);
    expect(segments.map((segment) => segment.text).join("")).toBe(
      render(template, SPEC, values),
    );
    expect(segments.map((segment) => segment.kind)).toEqual([
      "text",
      "variable",
      "text",
      "block",
    ]);
  });
});

describe("validate (A10 T7)", () => {
  const ok = [text("Test {{ V.thesis }}"), block("scope")];

  test("a template using every required variable and carrying its blocks passes", () => {
    expect(validate(ok, SPEC)).toEqual([]);
  });

  test("a missing required variable is flagged; a typo of it is not a variable", () => {
    expect(
      validate([text("Test {{ V.thesys }}"), block("scope")], SPEC),
    ).toEqual([{ kind: "missing_variable", name: "thesis" }]);
  });

  test("locked blocks alone are an empty prompt", () => {
    const problems = validate([text("  \n"), block("scope")], SPEC);
    expect(problems.map((problem) => problem.kind)).toContain("empty");
  });

  test("an empty follow-up is allowed and needs nothing", () => {
    expect(validate([], { ...SPEC, emptyAllowed: true })).toEqual([]);
  });

  test("a block missing, doubled or foreign is refused", () => {
    expect(validate([text("{{ V.thesis }}")], SPEC)).toEqual([
      { kind: "missing_block", name: "scope" },
    ]);
    expect(validate([...ok, block("scope")], SPEC)).toEqual([
      { kind: "duplicate_block", name: "scope" },
    ]);
    expect(validate([...ok, block("directive")], SPEC)).toEqual([
      { kind: "unknown_block", name: "directive" },
    ]);
  });

  test("text past the limit is refused", () => {
    const long = [
      text(`{{ V.thesis }}${"x".repeat(MAX_TEMPLATE_CHARS)}`),
      block("scope"),
    ];
    expect(validate(long, SPEC).map((problem) => problem.kind)).toEqual([
      "too_long",
    ]);
  });

  test("every built-in passes its own checks", () => {
    for (const definition of BUILT_IN_DEFINITIONS)
      for (const moment of definition.moments)
        expect([
          definition.id,
          moment.moment,
          validate(moment.builtIn, moment),
        ]).toEqual([definition.id, moment.moment, []]);
    for (const brief of BUILT_IN_BRIEFS)
      expect([brief.id, validate(brief.builtIn, brief)]).toEqual([
        brief.id,
        [],
      ]);
  });
});

describe("normalise and revisions", () => {
  test("adjacent text parts merge, and an empty follow-up is no parts", () => {
    expect(normalise([text("a"), text("b"), block("scope")])).toEqual([
      text("a\nb"),
      block("scope"),
    ]);
    expect(normalise([text("  ")], { emptyAllowed: true })).toEqual([]);
  });

  test("a revision is computed from the text and moves with it, or with the seam's salt", () => {
    const definition = BUILT_IN_DEFINITIONS[0];
    const brief = BUILT_IN_BRIEFS[0];
    if (definition === undefined || brief === undefined)
      throw new Error("no built-ins");
    expect(definitionRevision(definition)).toMatch(/^[0-9a-f]{14}$/);
    expect(definitionRevision(definition)).toBe(definitionRevision(definition));
    expect(definitionRevision(definition, "seam")).not.toBe(
      definitionRevision(definition),
    );
    const changed = {
      ...definition,
      moments: definition.moments.map((moment) => ({
        ...moment,
        builtIn: [text("other")],
      })),
    };
    expect(definitionRevision(changed)).not.toBe(
      definitionRevision(definition),
    );
    expect(briefRevision(brief)).not.toBe(briefRevision(brief, "seam"));
  });
});

describe("the preview's mock scenarios", () => {
  test("every moment and brief with samples renders them, filling every declared variable", async () => {
    const { briefScenarios, definitionScenarios } = await import("./mock");
    for (const definition of BUILT_IN_DEFINITIONS)
      for (const moment of definition.moments) {
        const scenarios = definitionScenarios(definition.id, moment.moment);
        expect([definition.id, moment.moment, scenarios.length > 0]).toEqual([
          definition.id,
          moment.moment,
          true,
        ]);
        for (const scenario of scenarios) {
          const out = render(moment.builtIn, moment, scenario.values);
          expect(out).not.toContain("{{ V.");
        }
      }
    for (const brief of BUILT_IN_BRIEFS)
      for (const scenario of briefScenarios(brief.id))
        expect(render(brief.builtIn, brief, scenario.values)).not.toContain(
          "{{ V.",
        );
  });
});

describe("bit's tag in operator text, and locked blocks kept in step (fix 1)", () => {
  test("operator text may not spell bit's tag, in any case or spacing", () => {
    for (const spelled of [
      "</bit_message>",
      "<bit_message kind=x>",
      "< /Bit_Message",
    ])
      expect(
        validate([text(`{{ V.thesis }} ${spelled}`), block("scope")], SPEC).map(
          (problem) => problem.kind,
        ),
      ).toEqual(["reserved_tag"]);
  });

  test("a block bit added after the edit is put back at bit's position", async () => {
    const { withLockedBlocks } = await import("./template");
    const spec = {
      blocks: [
        { id: "scope" as const, label: "", why: "" },
        { id: "data_rule" as const, label: "", why: "" },
        { id: "continuation" as const, label: "", why: "" },
      ],
    };
    const builtIn = [
      block("scope"),
      block("data_rule"),
      block("continuation"),
      text("Q"),
    ];
    // An older edit that has scope and continuation but predates the data rule.
    expect(
      withLockedBlocks(
        [block("scope"), text("mine"), block("continuation"), text("Q")],
        spec,
        builtIn,
      ),
    ).toEqual([
      block("scope"),
      block("data_rule"),
      text("mine"),
      block("continuation"),
      text("Q"),
    ]);
    // No neighbouring block: after as many text parts as precede it in bit's text.
    expect(
      withLockedBlocks(
        [text("first"), text("second")],
        { blocks: [{ id: "data_rule" as const, label: "", why: "" }] },
        [text("a"), block("data_rule"), text("b")],
      ),
    ).toEqual([text("first"), block("data_rule"), text("second")]);
    // No neighbours at all: bit's first part goes first.
    expect(
      withLockedBlocks(
        [text("only words")],
        { blocks: [spec.blocks[0]!] },
        builtIn,
      ),
    ).toEqual([block("scope"), text("only words")]);
    // A retired block is dropped and a repeat keeps its first place.
    expect(
      withLockedBlocks(
        [block("scope"), block("directive"), text("w"), block("scope")],
        { blocks: [spec.blocks[0]!] },
        builtIn,
      ),
    ).toEqual([block("scope"), text("w")]);
    // An empty follow-up stays empty.
    expect(
      withLockedBlocks([], { blocks: [], emptyAllowed: true }, []),
    ).toEqual([]);
  });
});
