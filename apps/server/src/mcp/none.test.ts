/**
 * The shared "none" schemas every MCP tool parameter uses (operator, 2026-11-27):
 * `optionalNone` reads absent and `null` as none, `optionalNoneId` reads the word `"null"`
 * as none too, and what a tool advertises is what it accepts.
 */
import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { Tool } from "effect/ai";
import { isNullWord, optionalNone, optionalNoneId } from "@bit/contracts";

const Params = Schema.Struct({
  text: optionalNone(Schema.String, { description: "Free text." }),
  flag: optionalNone(Schema.Boolean),
  list: optionalNone(Schema.Array(Schema.NonEmptyString)),
  id: optionalNoneId(Schema.NonEmptyString.check(Schema.isPattern(/^drf_/)), {
    description: "A draft id.",
  }),
  required: Schema.NonEmptyString,
});

const decode = (input: Record<string, unknown>) => {
  const result = Schema.decodeUnknownResult(Params)({
    required: "kept",
    ...input,
  });
  return result._tag === "Success"
    ? { ok: true as const, value: result.success }
    : { ok: false as const, message: String(result.failure) };
};

describe("optionalNone", () => {
  test("absent and null both decode to absent: one representation", () => {
    for (const input of [{}, { text: null, flag: null, list: null }]) {
      const decoded = decode(input);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;
      expect(Object.keys(decoded.value).sort()).toEqual(["required"]);
      expect("text" in decoded.value).toBe(false);
    }
  });

  test("a real value still decodes through its own schema", () => {
    const decoded = decode({ text: "a note", flag: false, list: ["int_1"] });
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.value.text).toBe("a note");
    expect(decoded.value.flag).toBe(false);
    expect(decoded.value.list).toEqual(["int_1"]);
  });

  test('free text keeps the word "null" as text', () => {
    const decoded = decode({ text: "null" });
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.value.text).toBe("null");
  });

  test("its own checks still refuse", () => {
    expect(decode({ list: [""] }).ok).toBe(false);
    expect(decode({ flag: "yes" }).ok).toBe(false);
  });
});

describe("optionalNoneId", () => {
  test('absent, null, "null" and " NULL " all decode to absent', () => {
    for (const id of [undefined, null, "null", " NULL ", "Null\n"]) {
      const decoded = decode(id === undefined ? {} : { id });
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;
      expect("id" in decoded.value).toBe(false);
    }
  });

  test("a real id still decodes, and a malformed one is still refused", () => {
    const decoded = decode({ id: "drf_abc" });
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.value.id).toBe("drf_abc");
    const refused = decode({ id: "nullable" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.message).toContain("drf_");
  });

  test("the null word is the whole value, trimmed, in any case", () => {
    expect(isNullWord("null")).toBe(true);
    expect(isNullWord("  NuLL\t")).toBe(true);
    expect(isNullWord("nullable")).toBe(false);
    expect(isNullWord("")).toBe(false);
  });
});

describe("what a tool advertises is what it accepts", () => {
  const schema = Tool.getJsonSchemaFromSchema(Params) as {
    properties: Record<
      string,
      { anyOf?: Array<{ type?: string }>; description?: string }
    >;
    required?: string[];
  };

  test("a none-able parameter is optional and names null", () => {
    expect(schema.required ?? []).toEqual(["required"]);
    for (const name of ["text", "flag", "list", "id"]) {
      const types = (schema.properties[name]?.anyOf ?? []).map(
        (each) => each.type,
      );
      expect(types).toContain("null");
      expect(types.filter((each) => each === "null")).toHaveLength(1);
    }
  });

  test("the description is advertised", () => {
    expect(schema.properties["text"]?.description).toBe("Free text.");
    expect(schema.properties["id"]?.description).toBe("A draft id.");
  });
});
