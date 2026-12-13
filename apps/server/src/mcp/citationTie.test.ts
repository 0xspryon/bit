/**
 * What record_observation tells a worker about the requests a triager reads (Follow-ups I,
 * ST5b F1): the login behind each session is cited with the rest, since the triager ties
 * each session to its account from what is cited alone.
 */
import { describe, expect, test } from "bun:test";

import { RECORD_OBSERVATION_DESCRIPTION } from "./tools";

describe("record_observation's requests", () => {
  test("asks for the login behind each session, says how to tie a session the worker did not log in for (Follow-ups J, R1-L1), and says an untied session is dismissed", () => {
    expect(RECORD_OBSERVATION_DESCRIPTION).toContain(
      [
        "Cite as well, for each session those requests carry, the login that issued it (or a",
        "request made with it whose response names the signed-in account, which is how to tie a session",
        "you did not log in for): the triager reads only what you cite, and dismisses a session",
        "no cited request ties to its account.",
      ].join("\n"),
    );
  });
});
