/**
 * Whether a session runs with full permissions, as the Agent sessions list and the goal's
 * session picker mark it (goal-loop slice 6b, decision 7).
 *
 * What a session may do comes from its role's entry in `@bit/prompts`' `ROLE_PERMISSIONS`,
 * which is the one place that decides it, and from which harness runs it:
 *
 * - **Claude Code** does what the map says: a `full` role runs under `bypassPermissions`,
 *   a `preapproved` one under `dontAsk` (`claudeCodeClient.ts`, `permissionOptions`).
 * - **OpenCode** gets no `permission` config from bit, for any role, so its session runs
 *   whatever the operator's `opencode.json` allows — by default, everything (measured on
 *   2026-11-06: an importer ran `curl`, wrote into the workspace and read `/etc/hostname`
 *   without an ask). It is marked, so the mark answers "which agents can do anything".
 * - A session whose instance this server no longer configures: its driver is not known,
 *   so the map's answer for its role stands.
 *
 * V2(chat): this is derived at read time, not recorded with the session, so a session that
 * ended before slice 6b on Claude Code under `dontAsk` is marked if its role is `full` now.
 * Recording the mode per session would need a column on four tables, for history only.
 */
import { ROLE_PERMISSIONS } from "@bit/prompts";
import type { PromptRole } from "@bit/contracts";

import { OPENCODE_DRIVER } from "./identity";

export const runsWithFullPermissions = (
  role: PromptRole,
  driver: string | undefined,
): boolean => driver === OPENCODE_DRIVER || ROLE_PERMISSIONS[role] === "full";
