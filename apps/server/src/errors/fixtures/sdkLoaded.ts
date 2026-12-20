/**
 * A process that starts error reporting with the DSN it is given (`-` for none), then
 * prints whether the reporter started and how many `@sentry/*` modules were loaded
 * (`reporting.test.ts`, er fix 1, L3). Bun's `require.cache` lists ES modules too.
 */
import { initErrorReporting } from "../reporting";

const given = process.argv[2];
const reporter = await initErrorReporting({
  dsn: given === "-" ? undefined : given,
  release: "bit@fixture",
  environment: "test",
  processHandlers: false,
});
const loaded = Object.keys(require.cache).filter((path) =>
  path.includes("@sentry"),
);
console.log(
  JSON.stringify({ started: reporter !== undefined, sentry: loaded.length }),
);
await reporter?.close(100);
