/**
 * What `bun run release`'s smoke test says when the installed server did not answer as
 * it should (`scripts/release.ts`; release review §7). Here, beside the CLI it smoke-tests,
 * so it has a test.
 */
export const smokeFailureSentence = (input: {
  /** The health answer, or `undefined` when nothing answered. */
  readonly answer:
    { readonly status?: string; readonly version?: string | null } | undefined;
  /** The server's exit status when it had exited by the end of the wait; `null` if not. */
  readonly exitCode: number | null;
  readonly version: string;
  readonly waitedSeconds: number;
}): string => {
  const said =
    input.answer !== undefined
      ? JSON.stringify(input.answer)
      : input.exitCode !== null
        ? `no answer (the server exited with status ${String(input.exitCode)})`
        : `no answer within ${String(input.waitedSeconds)} s`;
  return `the smoke test's health answer was ${said}, not { status: "ok", version: "${input.version}" }`;
};
