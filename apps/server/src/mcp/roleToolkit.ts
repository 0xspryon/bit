/**
 * Each role's MCP toolkit, built from **the role list in `@bit/prompts`** (goal-loop slice 3).
 *
 * The role list is the single source of each role's tool names: Target settings shows it
 * read-only, the agent registry's grants read it, and every endpoint here is built from it.
 * {@link roleToolkit} takes a role and the tool definitions by name, and makes the toolkit
 * from the **list's** names in the list's order — so a prompt can never grant a tool, and a
 * tool cannot be served without being on the list.
 *
 * Both halves are checked twice. At compile time the definitions passed must be exactly the
 * role's names: a listed name with no definition is a missing property, an extra one is
 * refused, and each definition's own `name` must equal its key. At run time
 * `roleToolkit.test.ts` holds every endpoint's toolkit and handler layer to the list: a
 * listed name with no handler, or a handler that is not listed, fails it.
 */
import { ENDPOINT_TOOLS } from "@bit/prompts";
import { Toolkit, type Tool } from "effect/ai";

/** The roles that have an MCP endpoint, and the fallback main agent, which is none. */
export type EndpointRole =
  | "importer"
  | "goal"
  | "main"
  | "fallback"
  | "worker"
  | "challenger"
  | "triager"
  | "main_evaluator"
  | "worker_evaluator"
  | "butler"
  | "report_reviewer";

type RoleNames<Role extends EndpointRole> =
  (typeof ENDPOINT_TOOLS)[Role][number];

/** The definitions one role's toolkit is made of: exactly its names, each named for its key. */
type RoleTools<Role extends EndpointRole> = {
  readonly [Name in RoleNames<Role>]: Tool.Any & { readonly name: Name };
};

/** One role's toolkit, its tools taken from the role list in the list's order. */
export const roleToolkit = <
  Role extends EndpointRole,
  const Tools extends RoleTools<Role>,
>(
  role: Role,
  tools: Tools & Record<Exclude<keyof Tools, RoleNames<Role>>, never>,
): Toolkit.Toolkit<Toolkit.ToolsByName<Tools>> =>
  Toolkit.make(
    ...ENDPOINT_TOOLS[role].map(
      (name: RoleNames<Role>) => (tools as RoleTools<Role>)[name],
    ),
  ) as unknown as Toolkit.Toolkit<Toolkit.ToolsByName<Tools>>;

/**
 * One role's handlers, checked against the role list when its endpoint is built: a listed
 * tool with no handler, or a handler for a tool the list does not name, is a defect — the
 * endpoint is never served with a surface other than its role's. The compiler already
 * refuses both through the toolkit's own types; this is the run-time half, which a test
 * holds every endpoint to (`roleToolkit.test.ts`).
 */
export const roleHandlers = <
  Role extends EndpointRole,
  Handlers extends Readonly<Record<string, unknown>>,
>(
  role: Role,
  handlers: Handlers,
): Handlers => {
  const problem = handlerMismatch(role, Object.keys(handlers));
  if (problem !== undefined) throw new Error(problem);
  return handlers;
};

/** Why a set of handler names is not exactly a role's tools, or `undefined` when it is. */
export const handlerMismatch = (
  role: EndpointRole,
  names: readonly string[],
): string | undefined => {
  const listed: readonly string[] = ENDPOINT_TOOLS[role];
  const missing = listed.filter((name) => !names.includes(name));
  const extra = names.filter((name) => !listed.includes(name));
  if (missing.length === 0 && extra.length === 0) return undefined;
  return `the ${role} endpoint's handlers are not its role's tool list: ${
    missing.length === 0 ? "" : `listed with no handler: ${missing.join(", ")}`
  }${missing.length > 0 && extra.length > 0 ? "; " : ""}${
    extra.length === 0 ? "" : `handled but not listed: ${extra.join(", ")}`
  }`;
};
