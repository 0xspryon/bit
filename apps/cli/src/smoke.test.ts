import { describe, expect, test } from "bun:test";

import { smokeFailureSentence } from "./smoke";

describe("the release smoke test's failure sentence (release review §7)", () => {
  test("a server that exited says so, with its status, not 'undefined'", () => {
    const sentence = smokeFailureSentence({
      answer: undefined,
      exitCode: 1,
      version: "0.0.0-x",
      waitedSeconds: 60,
    });
    expect(sentence).toBe(
      `the smoke test's health answer was no answer (the server exited with status 1), not { status: "ok", version: "0.0.0-x" }`,
    );
    expect(sentence).not.toContain("undefined");
  });

  test("silence and a wrong answer are each said as what they were", () => {
    expect(
      smokeFailureSentence({
        answer: undefined,
        exitCode: null,
        version: "1.0.0",
        waitedSeconds: 60,
      }),
    ).toContain("was no answer within 60 s,");
    expect(
      smokeFailureSentence({
        answer: { status: "ok", version: "0.9.0" },
        exitCode: null,
        version: "1.0.0",
        waitedSeconds: 60,
      }),
    ).toContain(`was {"status":"ok","version":"0.9.0"},`);
  });
});
