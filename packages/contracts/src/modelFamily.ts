/**
 * Which family a model is of, and whether a fallback is of another one than the agent it
 * stands in for: the main agent (round fallback1), or the default worker (workerfb1).
 *
 * A provider's safety filter goes with the model family, so a second agent helps only
 * when it runs a model of another family. The family is the first word of the **real**
 * model's name: `claude-opus-5-5` is `claude`, `glm-5.3` is `glm`. bit keeps no list of
 * models or families, but for OpenAI's, which go by several first words and one filter; the names are the harness's ({@link realModelOf}), and a choice whose
 * real model cannot be told has no family, which is not the same as another family.
 *
 * Browser-safe.
 */
import { listedModelOf } from "./modelOption";

/** What {@link realModelOf} reads of a harness's model list. */
export interface FamilyModel {
  readonly id: string;
  readonly reportedAs?: string | undefined;
  readonly runs?: string | undefined;
}

/**
 * The real model a choice runs, or `undefined` when the harness's list does not say.
 *
 * Pi names a model outright, after its provider: `zai/glm-5.3`. Claude Code's list says what
 * each choice runs: `opus` is `claude-opus-5-5`, or `glm-5.3` on a z.ai instance. A Claude
 * Code id the list says nothing about stays unknown, however real it looks: an instance can
 * answer `claude-…` with another provider's model.
 */
export const realModelOf = (
  models: readonly FamilyModel[],
  model: string,
): string | undefined => {
  const listed = listedModelOf(models, model);
  const said = listed?.runs ?? listed?.reportedAs;
  if (said !== undefined) return said;
  const slash = model.lastIndexOf("/");
  const name = slash < 0 ? "" : model.slice(slash + 1).trim();
  return name === "" ? undefined : name;
};

/** The family of a real model's name, or `undefined` when it does not start with a word. */
export const modelFamilyOf = (realName: string): string | undefined => {
  const name = realName
    .slice(realName.lastIndexOf("/") + 1)
    .trim()
    .toLowerCase()
    // A provider written with dots: `us.anthropic.claude-opus-5-5`.
    .replace(/^(?:[a-z]+\.)+(?=[a-z])/u, "");
  return /^(?:o\d|chatgpt|codex)/u.test(name)
    ? "gpt"
    : /^[a-z]+/u.exec(name)?.[0];
};

/** One agent's model as the check compares it. */
export interface FamilyChoice {
  /** What the choice names, for the sentence when its real model is unknown. */
  readonly model: string;
  readonly real: string | undefined;
}

export interface FallbackFamilyProblem {
  readonly reason: "same_family" | "unknown_model";
  readonly message: string;
}

/** What the two are called in a problem's sentence, without an article's capital. */
export interface FamilyNames {
  readonly main: string;
  readonly fallback: string;
}

export const MAIN_AGENT_PAIR: FamilyNames = {
  main: "main agent",
  fallback: "fallback main agent",
};
export const WORKER_PAIR: FamilyNames = {
  main: "default worker",
  fallback: "fallback worker",
};

/**
 * Why this fallback cannot stand in for this main agent (or default worker), or `undefined`
 * when their models are of two families. The one rule the settings check and an opening
 * round share.
 */
export const fallbackFamilyProblem = (
  main: FamilyChoice,
  fallback: FamilyChoice,
  names: FamilyNames = MAIN_AGENT_PAIR,
): FallbackFamilyProblem | undefined => {
  const mainFamily =
    main.real === undefined ? undefined : modelFamilyOf(main.real);
  const fallbackFamily =
    fallback.real === undefined ? undefined : modelFamilyOf(fallback.real);
  const unknown = (who: string, choice: FamilyChoice) => ({
    reason: "unknown_model" as const,
    message: `The real model behind ${who}'s '${choice.model}' cannot be told: its harness does not say which model it runs. The ${names.fallback} must run a model of another family than the ${names.main}, and that cannot be checked.`,
  });
  if (fallbackFamily === undefined)
    return unknown(`the ${names.fallback}`, fallback);
  if (mainFamily === undefined) return unknown(`the ${names.main}`, main);
  return mainFamily === fallbackFamily
    ? {
        reason: "same_family",
        message: `The ${names.fallback} runs ${fallback.real ?? ""} and the ${names.main} runs ${main.real ?? ""}, both of the ${mainFamily} family. A safety filter that stops one would stop the other too: pick a fallback of another family.`,
      }
    : undefined;
};
