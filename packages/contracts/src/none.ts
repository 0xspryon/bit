import { Option, Schema, SchemaTransformation } from "effect";

/**
 * How bit's MCP tool parameters take "none" (operator, 2026-11-27).
 *
 * Two provider behaviours broke a parameter whose "none" was spelled one way only:
 *
 * - **OpenAI models send `null` for an optional parameter they leave empty.** A plain
 *   `Schema.optional(X)` advertises `anyOf: [X, null]` (JSON has no `undefined`) and then
 *   refuses the `null` it advertised, so the call is wasted.
 * - **z.ai turns JSON `null` into the string `"null"`** in a `string | null` field. A
 *   required nullable address could then never be set to none from GLM.
 *
 * So a parameter whose null and absence mean the same thing is declared with
 * {@link optionalNone}: optional, `null` accepted, and the handler sees one representation —
 * absent. An id- or address-shaped parameter with a fixed format uses {@link optionalNoneId},
 * which also reads the word `"null"` (trimmed, any case) as none: it can never be a valid id.
 * A free-text parameter never does that, because there `"null"` could be meant.
 *
 * What the tool advertises is the encoded side: `anyOf: [X, null]`, not in `required`.
 * That is exactly what is accepted, so the schema a model is shown and the decoder agree.
 *
 * Browser-safe: Effect Schema only.
 */

/** The word a z.ai model sends for JSON null: `"null"`, trimmed, in any case. */
export const isNullWord = (value: string): boolean =>
  value.trim().toLowerCase() === "null";

interface NoneOptions {
  /** The parameter's description, as the tool advertises it. */
  readonly description?: string;
}

const described = <S extends Schema.Top>(
  schema: S,
  options: NoneOptions | undefined,
): S =>
  options?.description === undefined
    ? schema
    : (schema.annotate({ description: options.description }) as S);

/**
 * An optional parameter whose `null` means the same as leaving it out.
 *
 * Absent and `null` both decode to absent; a value decodes through `schema` as before.
 */
export const optionalNone = <S extends Schema.Top>(
  schema: S,
  options?: NoneOptions,
) =>
  Schema.optionalKey(described(Schema.NullOr(schema), options)).pipe(
    Schema.decodeTo(
      Schema.optionalKey(Schema.toType(schema)),
      SchemaTransformation.transformOptional<S["Type"], S["Type"] | null>({
        decode: (value) =>
          Option.filter(value, (each): each is S["Type"] => each !== null),
        encode: (value) => value,
      }),
    ),
  );

/**
 * An optional id- or address-shaped parameter with a fixed format (`obs_…#uN`, `drf_…`).
 *
 * Absent, `null` and the word `"null"` (trimmed, any case) all decode to absent; any other
 * string decodes through `schema`, so its own checks still refuse a malformed id.
 */
export const optionalNoneId = <
  S extends Schema.Top & { readonly Encoded: string },
>(
  schema: S,
  options?: NoneOptions,
) =>
  Schema.optionalKey(described(Schema.NullOr(Schema.String), options)).pipe(
    Schema.decodeTo(
      Schema.optionalKey(schema),
      SchemaTransformation.transformOptional<S["Encoded"], string | null>({
        decode: (value) =>
          Option.filter(
            value,
            (each): each is string => each !== null && !isNullWord(each),
          ),
        encode: (value) => value,
      }),
    ),
  );

/**
 * A required `string | null` parameter whose null has a meaning of its own — a host asset's
 * `method`, an unauthenticated actor's `account`, an unknown `role` — read the same from a
 * z.ai model, which sends JSON null as the word `"null"` (operator, 2026-11-27).
 *
 * `null` and the word `"null"` (trimmed, any case) decode to `null`; any other string goes
 * through `schema`. Not absent: the field stays required, because its null is a fact. Used
 * only where the word cannot be meant — no HTTP method, and no realistic account or role,
 * is spelled "null".
 */
export const nullableWord = <
  S extends Schema.Top & { readonly Encoded: string },
>(
  schema: S,
  options?: NoneOptions,
) =>
  described(Schema.NullOr(Schema.String), options).pipe(
    Schema.decodeTo(
      Schema.NullOr(schema),
      SchemaTransformation.transform<string | null, string | null>({
        decode: (value) => (value !== null && isNullWord(value) ? null : value),
        encode: (value) => value,
      }),
    ),
  );
