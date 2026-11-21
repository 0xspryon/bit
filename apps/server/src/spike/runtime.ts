/**
 * Shared paths for the hand-run spikes and proofs.
 *
 * Everything a spike writes lands under a gitignored runtime directory. The worker-spike
 * layer that used to live here was built on a harness bit no longer drives, and went with it.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { Effect } from "effect";

export const RUNTIME_DIR = join(process.cwd(), ".runtime");

/**
 * Lays out the worker's workspace: the spike's own fixture files, written into a scratch
 * directory. A server must never write them into a folder an operator picked.
 *
 * It also installed the pre-execution policy hook until that gate was removed
 * (2026-11-06, at the operator's request).
 */
export const prepareWorkspace = Effect.fnUntraced(function* (input: {
  readonly workspace: string;
  readonly files: Readonly<Record<string, string>>;
}) {
  yield* Effect.sync(() => {
    mkdirSync(input.workspace, { recursive: true });
  });
  yield* Effect.forEach(Object.entries(input.files), ([name, content]) =>
    Effect.promise(async () => {
      const target = join(input.workspace, name);
      mkdirSync(dirname(target), { recursive: true });
      await Bun.write(target, content);
    }),
  );
});
