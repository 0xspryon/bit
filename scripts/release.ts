/**
 * `bun run release <version>`: builds `releases/bit-<version>.tgz`, an installable `bit`
 * (release design §5).
 *
 * In order, stopping at the first failure:
 *
 * 1. Refuses a dirty tree, a checkout not on develop, a version that is not semver, one
 *    whose tag exists, or one whose `release/<version>` branch exists here or on origin.
 * 2. Builds the web app (unminified, `apps/web/vite.config.ts`).
 * 3. Bundles the CLI and the server's three entries in one `bun build`, with the version
 *    stamped in (`--define __BIT_RELEASE_VERSION__`, read by `apps/server/src/release.ts`:
 *    what makes the build a release) and every npm dependency external — workspace packages
 *    are bundled in, so the package installs only what is on npm.
 * 4. Assembles the package (`package.json` with `bin: { bit }` and the server's
 *    dependencies at the exact versions it declares, `dist/`, `dist/web/`).
 * 5. **Smoke test:** installs the package into a throwaway Bun prefix, runs `bit serve` on a
 *    throwaway config folder and port, checks health (with the version) and that `/` is the
 *    web app, and stops it.
 * 6. `bun pm pack` into `releases/` and a `.sha256`.
 * 7. Cuts `release/<version>` from develop with one commit: the version in the root
 *    `package.json` and a `CHANGELOG.md` section (develop's first-parent log since the
 *    previous release tag). Tags that commit `bit-v<version>`, locally, and fast-forwards
 *    develop to it, so the next release starts from this changelog. Writes
 *    `releases/bit-<version>.md` (the commit and the log since the previous tag).
 * 8. Pushes `release/<version>` to origin. The tag is not pushed.
 *
 * The full gates are not re-run here: they belong to the work merged into develop.
 *
 * Work folders go under `BIT_RELEASE_WORK` (default: `bit-release-work/<version>` beside
 * the repository, never inside it), and are moved to the trash with `bit-trash` when it
 * exists; otherwise their paths are printed. `BIT_RELEASE_SMOKE_PORT` fixes the smoke
 * test's port (default: a free one).
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { smokeFailureSentence } from "../apps/cli/src/smoke";
import { PROTOTYPE_STATES_LABEL } from "../apps/web/src/lib/prototypeStates";

const repositoryRoot = join(import.meta.dir, "..");
const releases = join(repositoryRoot, "releases");

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const fail = (sentence: string): never => {
  console.error(`release: ${sentence}`);
  process.exit(1);
};

const run = (
  command: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
  } = {},
): string => {
  const result = Bun.spawnSync([...command], {
    cwd: options.cwd ?? repositoryRoot,
    env: options.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    fail(
      `${command.join(" ")} failed (${String(result.exitCode)}):\n${result.stdout.toString()}${result.stderr.toString()}`,
    );
  }
  return result.stdout.toString();
};

const step = (text: string) => {
  console.log(`release: ${text}`);
};

/* ── 1. Refusals ─────────────────────────────────────────────────────────────── */

const version = process.argv[2] ?? "";
if (!SEMVER.test(version)) {
  fail(`'${version}' is not a semver version: bun run release 1.2.3`);
}
const tag = `bit-v${version}`;
if (run(["git", "status", "--porcelain"]).trim() !== "") {
  fail("the working tree is not clean: commit or remove the changes first");
}
if (run(["git", "tag", "--list", tag]).trim() !== "") {
  fail(`the tag ${tag} exists: this version was released already`);
}
const current = run(["git", "rev-parse", "--abbrev-ref", "HEAD"]).trim();
if (current !== "develop") {
  fail(
    `a release is cut from develop, and this checkout is on ${current}: git switch develop`,
  );
}
const branch = `release/${version}`;
if (run(["git", "branch", "--list", branch]).trim() !== "") {
  fail(`the branch ${branch} exists here: this version was cut already`);
}
// Asked before anything is built, so an unreachable origin is known at once.
if (
  run([
    "git",
    "ls-remote",
    "--heads",
    "origin",
    `refs/heads/${branch}`,
  ]).trim() !== ""
) {
  fail(`origin already has the branch ${branch}`);
}

const work =
  process.env["BIT_RELEASE_WORK"] ??
  join(dirname(repositoryRoot), "bit-release-work", version);
if (existsSync(work)) fail(`${work} exists: move it away first`);
const staging = join(work, "package");
const dist = join(staging, "dist");
mkdirSync(dist, { recursive: true });

/* ── 2. The web app ──────────────────────────────────────────────────────────── */

step("building the web app");
const webBuild = join(repositoryRoot, "apps", "web", "build");
// Emptied first: neither the web build nor turbo's cache restore removes what an earlier
// build left in the folder, and everything in it is copied into the package — a stale
// chunk would ship, and would trip the picker check below (lan fix 1).
rmSync(webBuild, { recursive: true, force: true });
run(["bunx", "turbo", "run", "build", "--filter=@bit/web", "--concurrency=1"]);
if (!existsSync(join(webBuild, "index.html"))) {
  fail(`${webBuild}/index.html is missing after the build`);
}
// The prototype's state picker is `bun run dev`'s only (lan review L6): a release shows
// it to anyone on the network who opens bit, so a build that still carries it is refused.
const carryingPicker = (readdirSync(webBuild, { recursive: true }) as string[])
  .map((name) => join(webBuild, name))
  .filter((path) => statSync(path).isFile())
  .filter((path) =>
    readFileSync(path, "utf8").includes(PROTOTYPE_STATES_LABEL),
  );
if (carryingPicker.length > 0) {
  fail(
    `the web build carries the prototype's state picker ("${PROTOTYPE_STATES_LABEL}", in ${carryingPicker.map((path) => basename(path)).join(", ")}); it is for bun run dev only`,
  );
}

/* ── 3. The bundle ───────────────────────────────────────────────────────────── */

const serverPackage = JSON.parse(
  readFileSync(join(repositoryRoot, "apps", "server", "package.json"), "utf8"),
) as { readonly dependencies: Record<string, string> };
const dependencies: Record<string, string> = {};
for (const [name, range] of Object.entries(serverPackage.dependencies)) {
  if (range.startsWith("workspace:")) continue;
  if (!EXACT.test(range)) {
    fail(
      `apps/server's dependency ${name} is '${range}', not an exact version`,
    );
  }
  dependencies[name] = range;
}

step(`bundling ${version}`);
run([
  "bun",
  "build",
  "apps/cli/src/bit.ts",
  "apps/server/src/main.ts",
  "apps/server/src/harness/claudeHistoryWorker.ts",
  "apps/server/src/harness/piBitTools.extension.ts",
  "--target=bun",
  "--define",
  `__BIT_RELEASE_VERSION__=${JSON.stringify(version)}`,
  ...Object.keys(dependencies).flatMap((name) => [
    "--external",
    name,
    "--external",
    `${name}/*`,
  ]),
  "--entry-naming=[name].[ext]",
  "--outdir",
  dist,
]);
for (const file of [
  "bit.js",
  "main.js",
  "claudeHistoryWorker.js",
  "piBitTools.extension.js",
]) {
  if (!existsSync(join(dist, file))) fail(`the bundle has no ${file}`);
}
const cli = join(dist, "bit.js");
const cliText = readFileSync(cli, "utf8");
writeFileSync(
  cli,
  cliText.startsWith("#!") ? cliText : `#!/usr/bin/env bun\n${cliText}`,
);

/* ── 4. The package ──────────────────────────────────────────────────────────── */

cpSync(webBuild, join(dist, "web"), { recursive: true });
writeFileSync(
  join(staging, "package.json"),
  `${JSON.stringify(
    {
      name: "bit",
      version,
      description: "bit, installed: runs in the background from ~/.bit",
      type: "module",
      bin: { bit: "dist/bit.js" },
      files: ["dist"],
      dependencies,
      engines: { bun: ">=1.4.3" },
    },
    null,
    2,
  )}\n`,
);

/* ── 5. Smoke test ───────────────────────────────────────────────────────────── */

const freePort = async (): Promise<number> => {
  const fixed = process.env["BIT_RELEASE_SMOKE_PORT"];
  if (fixed !== undefined && fixed !== "") return Number(fixed);
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = probe.port ?? 0;
  await probe.stop(true);
  return port;
};

step("packing");
// Into the work folder first: `releases/` only ever gets a package that passed the smoke test.
const packedInWork = join(work, `bit-${version}.tgz`);
run(["bun", "pm", "pack", "--destination", work, "--quiet"], {
  cwd: staging,
});
if (!existsSync(packedInWork))
  fail(`bun pm pack did not write ${packedInWork}`);

step("smoke test: installing into a throwaway prefix");
const prefix = join(work, "smoke-prefix");
const config = join(work, "smoke-config");
mkdirSync(prefix, { recursive: true });
mkdirSync(config, { recursive: true, mode: 0o700 });
// Never the operator's own global prefix.
const smokeEnvironment: Record<string, string | undefined> = {
  ...process.env,
  BUN_INSTALL: prefix,
};
run(["bun", "add", "-g", packedInWork], { env: smokeEnvironment });
const installedBit = join(prefix, "bin", "bit");
if (!existsSync(installedBit)) fail(`no ${installedBit} after bun add -g`);

const port = await freePort();
writeFileSync(join(config, "bit.env"), `PORT=${String(port)}\nHARNESS=0\n`, {
  mode: 0o600,
});
step(`smoke test: bit serve on port ${String(port)}`);
const served = Bun.spawn([installedBit, "serve", "--config-dir", config], {
  cwd: config,
  env: smokeEnvironment,
  stdout: Bun.file(join(work, "smoke-serve.log")),
  stderr: "pipe",
});
const origin = `http://127.0.0.1:${String(port)}`;
let healthy: { status?: string; version?: string | null } | undefined;
for (let tries = 0; tries < 120 && healthy === undefined; tries += 1) {
  await Bun.sleep(500);
  if (served.exitCode !== null) break;
  try {
    const response = await fetch(`${origin}/api/v1/health`, {
      signal: AbortSignal.timeout(1000),
    });
    if (response.ok) healthy = (await response.json()) as typeof healthy;
  } catch {
    // Not up yet.
  }
}
let page = "";
if (healthy !== undefined) {
  try {
    page = await (
      await fetch(`${origin}/`, { signal: AbortSignal.timeout(5000) })
    ).text();
  } catch {
    // Checked below: an empty page is not the web app.
  }
}
// Whether it had exited by itself, read before it is stopped below.
const exitedEarly = served.exitCode;
// Stopped by its own handle whatever happened above, so no smoke server outlives the script.
served.kill("SIGTERM");
await served.exited;
if (healthy?.status !== "ok" || healthy.version !== version) {
  fail(
    `${smokeFailureSentence({ answer: healthy, exitCode: exitedEarly, version, waitedSeconds: 60 })}. Kept for a look: ${work} (stderr: ${await new Response(served.stderr).text()})`,
  );
}
if (!page.includes("<!doctype html>") || !page.includes("_app/immutable")) {
  fail(`GET / did not return the web app. Kept for a look: ${work}`);
}
step(
  `smoke test passed: health { status: "ok", version: "${version}" }, / is the web app`,
);

/* ── 6. Checksum and notes ───────────────────────────────────────────────────── */

mkdirSync(releases, { recursive: true });
const packed = join(releases, `bit-${version}.tgz`);
cpSync(packedInWork, packed);

const digest = new Bun.CryptoHasher("sha256")
  .update(readFileSync(packed))
  .digest("hex");
writeFileSync(`${packed}.sha256`, `${digest}  ${basename(packed)}\n`);

const previous = run(["git", "tag", "--list", "bit-v*", "--sort=-creatordate"])
  .split("\n")
  .map((line) => line.trim())
  .find((line) => line !== "");

/* ── 7. The release commit: version, changelog, branch, tag ──────────────────── */

// develop's own line (merges and direct commits), not every commit of every round.
const entries = run(
  previous === undefined
    ? ["git", "log", "--first-parent", "--format=- %s (%h)", "-n", "50", "HEAD"]
    : [
        "git",
        "log",
        "--first-parent",
        "--format=- %s (%h)",
        `${previous}..HEAD`,
      ],
).trimEnd();

step(`cutting ${branch} from develop`);
run(["git", "switch", "-c", branch]);

const rootPackagePath = join(repositoryRoot, "package.json");
const rootPackage = JSON.parse(readFileSync(rootPackagePath, "utf8")) as Record<
  string,
  unknown
>;
writeFileSync(
  rootPackagePath,
  `${JSON.stringify(
    {
      name: rootPackage["name"],
      version,
      ...Object.fromEntries(
        Object.entries(rootPackage).filter(
          ([key]) => key !== "name" && key !== "version",
        ),
      ),
    },
    null,
    2,
  )}\n`,
);

const changelogPath = join(repositoryRoot, "CHANGELOG.md");
const changelog = existsSync(changelogPath)
  ? readFileSync(changelogPath, "utf8")
  : "# Changelog\n\nEach release of bit, newest first. `bun run release` writes it.\n";
const section = [
  `## ${version} (${new Date().toISOString().slice(0, 10)})`,
  "",
  previous === undefined
    ? "First release. The last 50 changes on develop:"
    : `Since ${previous}:`,
  "",
  entries,
  "",
].join("\n");
const firstSection = changelog.indexOf("\n## ");
writeFileSync(
  changelogPath,
  firstSection === -1
    ? `${changelog.trimEnd()}\n\n${section}`
    : `${changelog.slice(0, firstSection + 1)}${section}\n${changelog.slice(firstSection + 1)}`,
);
run(["bunx", "prettier", "--write", "package.json", "CHANGELOG.md"]);

const unexpected = run(["git", "status", "--porcelain"])
  .split("\n")
  .map((line) => line.slice(3).trim())
  .filter(
    (path) => path !== "" && path !== "package.json" && path !== "CHANGELOG.md",
  );
if (unexpected.length > 0) {
  fail(
    `the build changed tracked files (${unexpected.join(", ")}); nothing was committed. You are on ${branch}: git switch develop, then look`,
  );
}
run(["git", "add", "package.json", "CHANGELOG.md"]);
run(["git", "commit", "--quiet", "-m", `release: bit ${version}`]);
const commit = run(["git", "rev-parse", "HEAD"]).trim();
run(["git", "tag", tag]);
// develop keeps the version and the changelog, so the next release builds on them.
run(["git", "switch", "--quiet", "develop"]);
run(["git", "merge", "--quiet", "--ff-only", branch]);

const log = run(
  previous === undefined
    ? ["git", "log", "--oneline", "-n", "50", "HEAD"]
    : ["git", "log", "--oneline", `${previous}..HEAD`],
);
writeFileSync(
  join(releases, `bit-${version}.md`),
  [
    `# bit ${version}`,
    "",
    `- commit: ${commit}`,
    `- package: bit-${version}.tgz (sha256 ${digest})`,
    `- previous release: ${previous ?? "none (the last 50 commits below)"}`,
    "",
    "## Changes",
    "",
    "```",
    log.trimEnd(),
    "```",
    "",
    `Install: \`bun add -g ${packed}\`, then \`bit start\`.`,
    "Upgrade: `bit upgrade releases/bit-" + version + ".tgz`.",
    "",
  ].join("\n"),
);

/* ── 8. Tidy up, and push the branch ─────────────────────────────────────────── */

const trash = Bun.which("bit-trash");
if (trash !== null) {
  run([trash, work]);
} else {
  console.log(`release: no bit-trash on PATH; remove ${work} yourself`);
}
console.log(`release: ${packed}`);
console.log(
  `release:   ${packed}.sha256, ${join(releases, `bit-${version}.md`)}`,
);
console.log(
  `release:   ${branch} at ${commit.slice(0, 8)} (package.json ${version}, CHANGELOG.md), tagged ${tag} (local), develop moved to it`,
);
step(`pushing ${branch} to origin`);
const pushed = Bun.spawnSync(
  ["git", "push", "--quiet", "--set-upstream", "origin", branch],
  { cwd: repositoryRoot, stdout: "pipe", stderr: "pipe" },
);
if (pushed.exitCode !== 0) {
  fail(
    `the release is built, committed and tagged, but pushing ${branch} failed (${String(pushed.exitCode)}): ${pushed.stderr.toString().trim()}. Push it yourself: git push -u origin ${branch}`,
  );
}
console.log(`release:   pushed ${branch} to origin (the tag stays local)`);
console.log(
  `release: install with  bun add -g ${packed}  (first time, then bit start), or  bit upgrade ${packed}`,
);
