/**
 * The shared "none" schemas every MCP tool parameter uses (operator, 2026-11-27):
 * `optionalNone` reads absent and `null` as none, `optionalNoneId` and `optionalNoneWord`
 * read the word `"null"` as none too, and what a tool advertises is what it accepts.
 */
import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { Tool } from "effect/ai";
import {
  isNullWord,
  nullableWord,
  ObservationActor,
  ObservationAssetInput,
  optionalNone,
  optionalNoneId,
  optionalNoneWord,
} from "@bit/contracts";

const Params = Schema.Struct({
  text: optionalNone(Schema.String, { description: "Free text." }),
  flag: optionalNone(Schema.Boolean),
  list: optionalNone(Schema.Array(Schema.NonEmptyString)),
  id: optionalNoneId(Schema.NonEmptyString.check(Schema.isPattern(/^drf_/)), {
    description: "A draft id.",
  }),
  word: optionalNoneWord(Schema.Literals(["slow", "fast"]), {
    description: "A speed.",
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

describe("optionalNoneWord: one word of a closed list (F1 review 1, L2)", () => {
  test('absent, null, "null" and " NULL " all decode to absent', () => {
    for (const word of [undefined, null, "null", " NULL ", "Null\n"]) {
      const decoded = decode(word === undefined ? {} : { word });
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;
      expect("word" in decoded.value).toBe(false);
    }
  });

  test("a word of the list decodes, and one off it is refused naming every word", () => {
    const decoded = decode({ word: "fast" });
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.value.word).toBe("fast");
    for (const word of ["quick", "nullable", ""]) {
      const refused = decode({ word });
      expect(refused.ok).toBe(false);
      if (refused.ok) continue;
      expect(refused.message).toContain('"slow"');
      expect(refused.message).toContain('"fast"');
    }
  });

  test('the tool advertises the list and null, never the word "null"', () => {
    const advertised = (
      Tool.getJsonSchemaFromSchema(Params) as {
        properties: Record<string, unknown>;
      }
    ).properties["word"];
    expect(advertised).toEqual({
      anyOf: [
        { type: "string", allOf: [{ enum: ["slow", "fast"] }] },
        { type: "null" },
      ],
      description: "A speed.",
    });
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
    for (const name of ["text", "flag", "list", "id", "word"]) {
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

describe("nullableWord: a required null with a meaning of its own (operator, 2026-11-27)", () => {
  const Actor = ObservationActor;
  const actor = (account: unknown, role: unknown) =>
    Schema.decodeUnknownResult(Actor)({
      id: "a1",
      account,
      role,
      clientIdentity: "default",
    });

  test('an actor\'s account and role: null and the word "null" are both null; text is kept', () => {
    for (const none of [null, "null", " NULL "]) {
      const decoded = actor(none, none);
      expect(decoded._tag).toBe("Success");
      if (decoded._tag === "Success") {
        expect(decoded.success.account).toBeNull();
        expect(decoded.success.role).toBeNull();
      }
    }
    const named = actor("alice", "shopper");
    expect(named._tag === "Success" ? named.success.account : "?").toBe(
      "alice",
    );
    const nullable = actor("nullable-user", "null-role");
    expect(nullable._tag === "Success" ? nullable.success.account : "?").toBe(
      "nullable-user",
    );
  });

  test('a linked asset\'s method: the word "null" links the host, as null does', () => {
    const decoded = Schema.decodeUnknownResult(ObservationAssetInput)({
      url: "http://127.0.0.1:8080/",
      method: "null",
      relation: "tested",
    });
    expect(
      decoded._tag === "Success" ? decoded.success.method : "?",
    ).toBeNull();
  });

  test("still required: absent is refused, not read as null", () => {
    const decoded = Schema.decodeUnknownResult(Actor)({
      id: "a1",
      role: null,
      clientIdentity: "default",
    });
    expect(decoded._tag).toBe("Failure");
  });

  test("advertised as string | null, required", () => {
    const Probe = Tool.make("probe", {
      description: "probe",
      parameters: Schema.Struct({
        method: nullableWord(Schema.NonEmptyString, { description: "m" }),
      }),
    });
    const schema = Tool.getJsonSchema(Probe) as {
      required?: readonly string[];
      properties?: Record<string, unknown>;
    };
    expect(schema.required ?? []).toContain("method");
    expect(JSON.stringify(schema.properties?.["method"])).toContain("null");
  });
});
