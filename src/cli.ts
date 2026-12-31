#!/usr/bin/env node
// latest-or-bust [base revision]: fails if a dependency added or changed since
// the base isn't the newest release. See README.md.

import { readdirSync, readFileSync } from "node:fs";
import { check, type CheckResult, type Place } from "./check.ts";
import { CONFIG_FILE, parseConfig } from "./config.ts";
import { defaultBase, inWorkingTree, resolveCommit, workingTree } from "./git.ts";
import { detect } from "./github.ts";
import { isRecord } from "./manifests.ts";
import { findProject } from "./project.ts";

const USAGE = `Usage: latest-or-bust [base revision]

Fails if a dependency that the working tree adds, or changes the version of,
since the base revision isn't the newest release npm-check-updates finds
(after the package manager's release-age cooldown, such as pnpm's
minimumReleaseAge, a day by default since pnpm 11). Checks the root
package.json, every workspace package's, and the catalogs in
pnpm-workspace.yaml, .yarnrc.yml or (Bun's) package.json. Works with npm,
pnpm, Yarn and Bun.

Checks the project it's run in, which can be in a subfolder of the
repository: the nearest folder with a package.json, or the workspace that one
is a package of.

Checks the package manager too, if the working tree sets or changes the
root package.json's packageManager, and Node.js, if it sets or changes
.node-version or .nvmrc: that must name the newest release of the newest LTS
line or a newer one ("26" names any 26.x). Exempt them as "pnpm" (or npm,
yarn, bun) and "node".

The base defaults to where HEAD branched from origin's default branch. On
GitHub Actions, it's the pull request's base on a pull_request run, and any
other run (a push, say) has nothing to check and passes, as do pull requests
from Dependabot and Renovate, and pull requests between the branches that
latest-or-bust.json lists as "promotions" (develop into master, say). Pass a
base revision to check against it regardless.

To hold a dependency back on purpose, exempt it in latest-or-bust.json at the
project's root, with the reason why:

  { "exempt": { "foo": { "reason": "foo 3 drops Node.js 22", "allow": "minor" } } }

"allow": "minor" still wants the newest release on its current major; without
it, the dependency isn't checked.

Options:
  -h, --help     Show this help
  -v, --version  Show the version`;

function version(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  return isRecord(manifest) && typeof manifest["version"] === "string"
    ? manifest["version"]
    : "unknown";
}

/** A file, with the named catalog or the package.json section when there is one. */
function where({ file, catalog, section, field }: Place): string {
  if (catalog !== undefined) return `${file} (catalog ${catalog})`;
  const part = section ?? field;
  return part === undefined ? file : `${file} (${part})`;
}

/** Lists what was checked, and the exemptions that applied. */
function reportChecked(result: CheckResult): void {
  for (const [file, names] of result.checked) {
    console.log(`${file}: ${names.join(", ")}`);
  }
  if (result.exempted.length === 0) return;
  console.log(`\nExempt in ${CONFIG_FILE}:`);
  for (const exempted of result.exempted) {
    const how = exempted.allow === "minor" ? "newest on its major" : "not checked";
    console.log(`  ${where(exempted)}  ${exempted.name}  (${how}: ${exempted.reason})`);
  }
}

function reportNotFound(result: CheckResult): void {
  if (result.notFound.length === 0) return;
  console.error(
    "\nNo release found (not on the registry or among Node.js's releases, or the registry unreachable or refusing the login):",
  );
  for (const notFound of result.notFound) {
    console.error(`  ${where(notFound)}  ${notFound.name}  ${notFound.spec}`);
  }
}

function reportOutdated(result: CheckResult): void {
  console.error("\nNot the newest release:");
  for (const outdated of result.outdated) {
    // Already exempt with "allow": "minor", so it's behind on its own major.
    const on =
      outdated.allow === "minor" ? ` (the newest on its major, as ${CONFIG_FILE} allows)` : "";
    console.error(
      `  ${where(outdated)}  ${outdated.name}  ${outdated.spec} → ${outdated.latest}${on}`,
    );
  }
  console.error(
    `\nUpdate them, or if one is held back on purpose, exempt it in ${CONFIG_FILE} with the reason why.`,
  );
}

/** Prints the result; true if the check passed. */
function report(result: CheckResult): boolean {
  if (result.checked.size === 0) {
    console.log("No dependencies were added or changed.");
    return true;
  }
  reportChecked(result);
  reportNotFound(result);
  if (result.outdated.length > 0) {
    reportOutdated(result);
    return false;
  }
  if (result.notFound.length > 0) return false;
  // By name, as exemptions are: one can be in more than one section or
  // catalog of a file, or in package.json's dependencies and its catalogs.
  const unchecked = new Set(
    result.exempted.filter((exempted) => exempted.allow === undefined).map(({ name }) => name),
  );
  const all = [...result.checked.values()].every((names) => names.every((n) => unchecked.has(n)));
  console.log(
    all
      ? `\nNothing to check: ${CONFIG_FILE} exempts all of them.`
      : "\nAll of them are the newest release.",
  );
  return true;
}

/** An error's message, followed by its causes'. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause === undefined ? error.message : `${error.message}: ${describe(error.cause)}`;
}

/** Says so if the project has npm-check-updates config, which isn't read. */
function noteNcurc(root: string): void {
  const ncurc = readdirSync(root).filter((file) => /^\.ncurc(\.[a-z]+)?$/.test(file));
  if (ncurc.length > 0) {
    console.error(
      `Note: latest-or-bust doesn't read ${ncurc.join(", ")}; it takes its exemptions from ${CONFIG_FILE}.`,
    );
  }
}

async function main(args: string[]): Promise<boolean> {
  const [first, ...rest] = args;
  if (first === "-h" || first === "--help") {
    console.log(USAGE);
    return true;
  }
  if (first === "-v" || first === "--version") {
    console.log(version());
    return true;
  }
  if (rest.length > 0 || first?.startsWith("-")) {
    console.error(USAGE);
    return false;
  }
  const cwd = process.cwd();
  // The project is found only when it's needed: that reads its manifests, and
  // a run with nothing to check doesn't depend on those.
  const promotions = () =>
    parseConfig(inWorkingTree(findProject(cwd).root, CONFIG_FILE)).promotions;
  const detected =
    first === undefined ? detect(workingTree(cwd).top, process.env, promotions) : undefined;
  if (detected !== undefined && "skip" in detected) {
    console.log(detected.skip);
    return true;
  }
  const { root, folder } = findProject(cwd);
  noteNcurc(root);
  let since: string;
  let base: string;
  if (detected !== undefined) {
    base = detected.base;
    since = `${detected.label} (${base})`;
  } else {
    const requested = first ?? defaultBase(root);
    base = resolveCommit(root, requested);
    since = requested === base ? base : `${requested} (${base})`;
  }
  const inFolder = folder === "." ? "" : ` in ${folder}`;
  console.log(`Checking dependencies added or changed${inFolder} since ${since}`);
  return report(await check({ root, base }));
}

try {
  if (!(await main(process.argv.slice(2)))) process.exitCode = 1;
} catch (error) {
  console.error(describe(error));
  process.exitCode = 1;
}
