/** The role list's permission map, per harness (goal-loop slice 6b, goal port P8). */
import { describe, expect, test } from "bun:test";

import {
  ROLE_PERMISSIONS,
  ROLES,
  fullAccessExplanation,
  roleSystemPrompt,
  runsWithFullAccess,
  sessionPermissions,
  triagerUnconfinedWarning,
} from "./index";

describe("each role's permissions, per harness", () => {
  test("on Claude Code, workers, the goal agent and the planner's main agent run with full permissions; challengers and the importer keep what they had, and the triager runs only what is pre-approved", () => {
    expect(ROLE_PERMISSIONS["claude-code"]).toEqual({
      importer: "preapproved",
      goal: "full",
      main: "full",
      worker: "full",
      challenger: "preapproved",
      // Confined to reading here (findings loop F4): it must never be able to send a
      // request. On Pi nothing confines it, which the UI warns of (F4 review 1, M1).
      triager: "preapproved",
      // Housekeeping through bit's tools only (surface tree ST3b-1).
      butler: "preapproved",
    });
  });

  test("on Pi, which has no permission gate, every role is full access", () => {
    expect(ROLE_PERMISSIONS.pi).toEqual({
      importer: "full",
      goal: "full",
      main: "full",
      worker: "full",
      challenger: "full",
      triager: "full",
      butler: "full",
    });
  });

  test("every role in the list has an entry on every driver, and there are exactly two drivers", () => {
    expect(Object.keys(ROLE_PERMISSIONS).sort()).toEqual(["claude-code", "pi"]);
    for (const row of Object.values(ROLE_PERMISSIONS))
      expect(Object.keys(row).sort()).toEqual(
        ROLES.map((role) => role.id).sort(),
      );
  });

  test("a session is handed Claude Code's entry, the only driver that reads it", () => {
    for (const role of ROLES)
      expect(sessionPermissions(role.id)).toBe(
        ROLE_PERMISSIONS["claude-code"][role.id],
      );
  });

  test("the full-access mark follows the driver's row; an unknown driver reads as Claude Code's", () => {
    expect(runsWithFullAccess("challenger", "claude-code")).toBe(false);
    expect(runsWithFullAccess("importer", "claude-code")).toBe(false);
    expect(runsWithFullAccess("worker", "claude-code")).toBe(true);
    expect(runsWithFullAccess("challenger", "pi")).toBe(true);
    expect(runsWithFullAccess("importer", "pi")).toBe(true);
    // A driver this build no longer has (OpenCode, removed in goal port C1) is read as
    // Claude Code's row, as any unknown driver is: an old OpenCode importer row is not
    // marked full access.
    expect(runsWithFullAccess("importer", "opencode")).toBe(false);
    expect(runsWithFullAccess("challenger", undefined)).toBe(false);
    expect(runsWithFullAccess("goal", undefined)).toBe(true);
    expect(runsWithFullAccess("challenger", "toString")).toBe(false);
  });
});

describe("what the full-access mark says, per harness (slice 6c §7, goal port D1)", () => {
  test("Claude Code names the operator's own limits; Pi says it has none; an unknown driver reads as Claude Code", () => {
    expect(fullAccessExplanation("claude-code")).toBe(
      "Can run any command; your own Claude Code deny rules and hooks still apply.",
    );
    expect(fullAccessExplanation("pi")).toBe(
      "Pi has no permission gate: it can run any command.",
    );
    expect(fullAccessExplanation(undefined)).toBe(
      fullAccessExplanation("claude-code"),
    );
  });
});

describe("a triager is confined to reading on Claude Code only (F4 review 1, M1)", () => {
  const ON_PI =
    "On Pi a check is not confined to reading: Pi has no permission gate, so bit cannot stop the triager running commands or sending requests to the target.";

  test("the warning beside a Pi triager's pill says what is true there and what Claude Code does instead", () => {
    expect(triagerUnconfinedWarning("pi")).toBe(
      `${ON_PI} On a Claude Code instance it runs only what that instance's settings allow.`,
    );
  });

  test("no warning on Claude Code, nor for a driver this server no longer configures", () => {
    expect(triagerUnconfinedWarning("claude-code")).toBeUndefined();
    expect(triagerUnconfinedWarning(undefined)).toBeUndefined();
    expect(triagerUnconfinedWarning("opencode")).toBeUndefined();
  });

  test("the warning follows the one permissions map, not a driver's name", () => {
    for (const driver of ["claude-code", "pi"] as const)
      expect(triagerUnconfinedWarning(driver) !== undefined).toBe(
        ROLE_PERMISSIONS[driver].triager === "full",
      );
  });

  test("the full-access mark on a triager says the check's own sentence; every other role keeps the harness's", () => {
    expect(fullAccessExplanation("pi", "triager")).toBe(ON_PI);
    expect(fullAccessExplanation("pi", "worker")).toBe(
      fullAccessExplanation("pi"),
    );
    // A Claude Code triager carries no mark; asked anyway, it reads as the harness's.
    expect(fullAccessExplanation("claude-code", "triager")).toBe(
      fullAccessExplanation("claude-code"),
    );
  });
});

describe("what bit's own rules tell a triager, on any harness (F4 review 1)", () => {
  const prompt = roleSystemPrompt("persona", { role: "triager" });

  test("M1: whatever else its session could run is not for this job — the only thing a Pi triager is held by", () => {
    expect(prompt).toContain(
      "never run a command against the target, send it a request, or replay or edit a stored one.",
    );
  });

  test("L2: it establishes which session sent each cited request and says so; a sender it cannot see is couldn't check, never valid", () => {
    expect(prompt).toContain(
      "For every cited request, establish which session sent it",
    );
    expect(prompt).toContain("say in your reason which session that was");
    expect(prompt).toContain(
      "answer couldnt_check with cause proxy_unreachable and say the session headers\nwere hidden. Never answer valid for a request whose sender you could not see.",
    );
  });
});
