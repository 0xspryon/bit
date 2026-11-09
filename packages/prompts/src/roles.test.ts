/** The role list's permission map (goal-loop slice 6b). */
import { describe, expect, test } from "bun:test";

import { ROLE_PERMISSIONS, ROLES } from "./index";

describe("each role's permissions", () => {
  test("workers, the goal agent and the planner's main agent run with full permissions; challengers and the importer keep what they had", () => {
    expect(ROLE_PERMISSIONS).toEqual({
      importer: "preapproved",
      goal: "full",
      main: "full",
      worker: "full",
      challenger: "preapproved",
    });
  });

  test("every role in the list has an entry", () => {
    expect(Object.keys(ROLE_PERMISSIONS).sort()).toEqual(
      ROLES.map((role) => role.id).sort(),
    );
  });
});
