import { describe, expect, test } from "bun:test";

import { envelopeUrlOf, parseDsn } from "./dsn";

describe("a DSN's parts", () => {
  test("key, host, port, path and project id", () => {
    expect(parseDsn("https://abc@errors.example.test/7")).toEqual({
      protocol: "https:",
      publicKey: "abc",
      host: "errors.example.test",
      pathPrefix: "",
      projectId: "7",
    });
    expect(parseDsn("http://abc@127.0.0.1:5001/sub/path/42")).toEqual({
      protocol: "http:",
      publicKey: "abc",
      host: "127.0.0.1:5001",
      pathPrefix: "/sub/path",
      projectId: "42",
    });
  });

  test("not a DSN: no key, no numeric project id, another scheme, a query", () => {
    for (const raw of [
      "",
      "https://errors.example.test/7",
      "https://abc@errors.example.test",
      "https://abc@errors.example.test/x",
      "ws://abc@errors.example.test/7",
      "https://abc@errors.example.test/7?x=1",
    ])
      expect(parseDsn(raw)).toBeUndefined();
  });

  test("the envelope endpoint, as the Sentry SDKs build it", () => {
    const dsn = parseDsn("http://abc@127.0.0.1:5001/sub/42");
    if (dsn === undefined) throw new Error("unparsed");
    expect(envelopeUrlOf(dsn)).toBe(
      "http://127.0.0.1:5001/sub/api/42/envelope/?sentry_key=abc",
    );
  });
});
