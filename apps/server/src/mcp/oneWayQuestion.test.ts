/**
 * An intent's question points one way (fuq, R1-L5): planners are told, where they write a
 * question, that it is one claim whose yes is what a positive asserts, never a choice
 * between two alternatives. Nothing checks a question against this; these tests pin only
 * that the words are where a planner reads them.
 */
import { describe, expect, test } from "bun:test";
import { SchemaAST } from "effect";

import { SaveDraftArgs } from "./challengerTools";
import {
  CREATE_EXPLORATION_INTENT_DESCRIPTION,
  CreateExplorationIntentArgs,
  CreateFindingIntentArgs,
  ONE_WAY_QUESTION,
  ProposeIntentArgs,
} from "./plannerTools";

/** A field's description, as the tool's JSON schema carries it to the planner. */
const described = (field: { readonly ast: SchemaAST.AST }): string =>
  SchemaAST.resolveDescription(field.ast) ?? "";

describe("an intent's question points one way (fuq, R1-L5)", () => {
  test("every tool a planner writes an intent's question with says it", () => {
    for (const params of [
      CreateExplorationIntentArgs,
      ProposeIntentArgs,
      CreateFindingIntentArgs,
    ])
      expect(described(params.fields.question)).toContain(ONE_WAY_QUESTION);
    expect(ONE_WAY_QUESTION).toContain(
      "its yes is what a positive observation asserts",
    );
  });

  test("the exploration intent's description and a draft's thesis say it too", () => {
    expect(
      CREATE_EXPLORATION_INTENT_DESCRIPTION.replace(/\s+/g, " "),
    ).toContain(
      "Its question points one way: one claim, whose yes is what a positive observation asserts; never which of two alternatives holds, since two alternatives are two intents.",
    );
    expect(described(SaveDraftArgs.fields.thesis)).toContain(
      "never which of two alternatives holds — two alternatives are two drafts.",
    );
  });
});
