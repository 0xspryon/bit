import { describe, expect, test } from "bun:test";

import { Cause, Data } from "effect";

import { readableMessage } from "./consoleLogger";

class TargetUnavailable extends Data.TaggedError("TargetUnavailable")<{
  readonly message: string;
}> {}

describe("the console logger's rendering (Follow-ups T review, R1-L2)", () => {
  test("a cause or an error in a record is one line naming what failed, not [Object ...]", () => {
    const rendered = readableMessage([
      "a target's interrupted triage could not be picked up",
      {
        targetId: "beta",
        cause: Cause.fail(
          new TargetUnavailable({ message: "beta's folder is missing" }),
        ),
        error: new Error("disk went away"),
      },
    ]) as readonly unknown[];
    expect(rendered[0]).toBe(
      "a target's interrupted triage could not be picked up",
    );
    expect(rendered[1]).toEqual({
      targetId: "beta",
      cause: "TargetUnavailable: beta's folder is missing",
      error: "Error: disk went away",
    });
  });

  test("a record without one is passed as it is", () => {
    const record = { targetId: "alpha", detail: "x" };
    const rendered = readableMessage(["text", record]) as readonly unknown[];
    expect(rendered[1]).toBe(record);
    expect(readableMessage("one string")).toBe("one string");
  });
});
