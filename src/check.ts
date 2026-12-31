// Checks that every dependency a change adds, or changes the version of, is
// the newest release: in the root package.json, each workspace package's, and
// the catalogs (pnpm-workspace.yaml's, .yarnrc.yml's and Bun's in the root
// package.json). So are the package manager in the root package.json's
// packageManager and the Node.js version in .node-version and .nvmrc, when
// the change sets or changes them. What the change leaves alone isn't
// checked: keeping that current is a job for Dependabot or Renovate.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { CONFIG_FILE, parseConfig, type Config } from "./config.ts";
import {
  atRevision,
  inWorkingTree,
  packageDirectories,
  resolvedAtRevision,
  workingTree,
} from "./git.ts";
import {
  catalogSpecs,
  changedEntries,
  changedNames,
  MANIFEST_SECTIONS,
  manifestCatalogSpecs,
  manifestSpecs,
  matchWorkspaces,
  parsing,
  PNPM_WORKSPACE,
  reachesOutside,
  workspacePatterns,
  type Section,
  type Specs,
} from "./manifests.ts";
import { newerReleases, type NcuOptions, type NcuQuery, type Upgrades } from "./ncu.ts";
import {
  fetchNodeReleases,
  judgeNode,
  NODE_VERSION_FILES,
  nodeVersionSpec,
  parseNodeSpec,
  type NodeRelease,
  type NodeVerdict,
} from "./node.ts";
import {
  bunCooldown,
  configuresInstall,
  detectPackageManager,
  MARKER_FILES,
  packageManagerField,
  packageManagerPackage,
  preapprovedPackages,
  setsAgeGate,
  yarnCooldown,
  type Cooldown,
} from "./packageManager.ts";
import { defaultCooldownConfig } from "./pnpm.ts";
import { upFrom } from "./project.ts";

const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : 1);

const BUNFIG = "bunfig.toml";
const YARNRC = ".yarnrc.yml";

/**
 * Where catalogs are defined, by file: pnpm's and Yarn's own files, and
 * Bun's root package.json. Each is checked whichever the package manager,
 * since only the one it reads would have catalogs.
 */
const CATALOGS: [file: string, specs: (text: string | undefined) => Specs][] = [
  [PNPM_WORKSPACE, catalogSpecs],
  [YARNRC, catalogSpecs],
  ["package.json", manifestCatalogSpecs],
];

// npm-check-updates' name for each package.json section.
const NCU_DEP = {
  dependencies: "prod",
  devDependencies: "dev",
  optionalDependencies: "optional",
} as const satisfies Record<Section, NcuQuery["dep"]>;

/** Where a dependency is: a file, and for a catalog entry, the catalog when the file doesn't say. */
export interface Place {
  /** The file it's in, relative to the root. */
  file: string;
  /**
   * The catalog it's in: a named catalog's name, or "default" for the
   * default catalog in package.json (pnpm-workspace.yaml's and
   * .yarnrc.yml's default catalog leave it undefined). Undefined for a
   * package's own dependencies.
   */
  catalog?: string;
  /**
   * The package.json section it's in, when its name is in more than one
   * section of the file; undefined otherwise.
   */
  section?: Section;
  /** "packageManager" for the package manager in package.json's packageManager field. */
  field?: "packageManager";
}

interface Outdated extends Place {
  name: string;
  /** Its version spec there. */
  spec: string;
  /** The spec npm-check-updates would upgrade it to. */
  latest: string;
  /** "minor" if latest-or-bust.json lets it stay on its major, so `latest` is the newest there. */
  allow?: "minor";
}

interface Exempted extends Place {
  name: string;
  reason: string;
  /** "minor" if it was checked against the newest release on its major; undefined if it wasn't checked. */
  allow?: "minor";
}

interface NotFound extends Place {
  name: string;
  /** Its version spec there. */
  spec: string;
}

export interface CheckResult {
  /**
   * Each file with added or changed dependencies, with their names (exempt
   * ones too); "package.json catalogs" for the root package.json's catalogs,
   * "package.json packageManager" for its package manager (named pnpm,
   * yarn…), and .node-version or .nvmrc for the Node.js version in it
   * (named node).
   */
  checked: Map<string, string[]>;
  /** The added or changed dependencies latest-or-bust.json exempts. */
  exempted: Exempted[];
  outdated: Outdated[];
  /**
   * The added or changed dependencies npm-check-updates found no release of
   * (not on the registry, or the registry unreachable or refusing the
   * login), and Node.js versions not among Node.js's releases. They fail
   * the check, since there's no telling if they're the newest.
   */
  notFound: NotFound[];
}

interface CheckOptions {
  /** The project's root: the top of the repository, or a subfolder of it. */
  root: string;
  /** The commit to compare the working tree with. */
  base: string;
}

/**
 * Bun's cooldown in the project: its bunfig.toml's settings, else the global
 * bunfig.toml's ($XDG_CONFIG_HOME/.bunfig.toml, else ~/.bunfig.toml), else
 * none.
 */
function bunCooldownAt(root: string): Cooldown {
  const global = join(process.env["XDG_CONFIG_HOME"] || homedir(), ".bunfig.toml");
  const hasGlobal = existsSync(global);
  const where = hasGlobal ? `${BUNFIG} or ${global}` : BUNFIG;
  // Read in parsing() too, so one that can't be read (a directory, say) is named.
  const cooldown = parsing(where, () =>
    bunCooldown(inWorkingTree(root, BUNFIG), hasGlobal ? readFileSync(global, "utf8") : undefined),
  );
  return cooldown ?? { minutes: 0, exclude: [] };
}

/**
 * Yarn's cooldown in a project without yarn.lock at the root, or in a
 * subfolder of the repository. npm-check-updates reads .yarnrc.yml only next
 * to the nearest lockfile, up from the root, so it would miss the project's
 * (or read another directory's), and any above the project, which Yarn reads
 * too: read here as it reads them, the nearest .yarnrc.yml that sets it, up
 * from the root to the top of the repository, else ~/.yarnrc.yml. The packages
 * it doesn't apply to are all of theirs together, as Yarn adds them up. It's
 * passed even when unset, so npm-check-updates doesn't look for one of its own.
 */
function yarnCooldownAt(root: string): Cooldown {
  const { top, folder } = workingTree(root);
  const yarnrcs = upFrom(folder).map((dir) => inWorkingTree(top, posix.join(dir, YARNRC)));
  let home: string | undefined;
  try {
    home = readFileSync(join(homedir(), YARNRC), "utf8");
  } catch {
    // None, or unreadable: npm-check-updates passes it over too.
  }
  const cooldown = yarnCooldown(yarnrcs.find(setsAgeGate), home);
  if (cooldown === undefined) return { minutes: 0, exclude: [] };
  const exclude = new Set([...cooldown.exclude, ...yarnrcs.flatMap(preapprovedPackages)]);
  return { ...cooldown, exclude: [...exclude] };
}

/**
 * The .yarnrc.yml files above a Yarn project, relative to its root: Yarn
 * takes their catalogs too. Not one beside a package.json, which is checked by
 * running there, with that project's exemptions; without one, it only can be
 * from here.
 */
function yarnrcsAbove(root: string): string[] {
  const { top, folder } = workingTree(root);
  return upFrom(folder)
    .slice(1)
    .filter((dir) => inWorkingTree(top, posix.join(dir, "package.json")) === undefined)
    .map((dir) => posix.join(posix.relative(folder, dir), YARNRC));
}

function outdatedIn(
  placeOf: (name: string) => Place,
  current: Specs,
  upgrades: Upgrades,
  target: NcuQuery["target"],
): Outdated[] {
  return [...upgrades].map(([name, latest]) => ({
    ...placeOf(name),
    name,
    spec: current.get(name) ?? "",
    latest,
    ...(target === "minor" ? { allow: target } : {}),
  }));
}

/**
 * npm-check-updates' options, worked out the first time it's asked about
 * something, so a change that touches no dependency doesn't run pnpm.
 */
type Ncu = () => Promise<NcuOptions>;

/**
 * Asks about one file's (or catalog's) changed dependencies, minus the
 * exempt ones: those allowed to stay on their major are asked about with
 * target "minor", and the rest aren't asked about at all.
 */
async function checkFile(
  ncu: Ncu,
  config: Config,
  result: CheckResult,
  placeOf: (name: string) => Place,
  query: Omit<NcuQuery, "names" | "target">,
  changed: Specs,
): Promise<void> {
  const latest: string[] = [];
  const minor: string[] = [];
  for (const name of changed.keys()) {
    const exemption = config.exempt.get(name);
    if (exemption === undefined) {
      latest.push(name);
      continue;
    }
    result.exempted.push({ ...placeOf(name), name, ...exemption });
    if (exemption.allow === "minor") minor.push(name);
  }
  const outdated: Outdated[] = [];
  const notFound: NotFound[] = [];
  for (const [names, target] of [
    [latest, "latest"],
    [minor, "minor"],
  ] as const) {
    if (names.length === 0) continue;
    const found = await newerReleases(await ncu(), { ...query, names: [...names], target });
    outdated.push(...outdatedIn(placeOf, changed, found.upgrades, target));
    for (const name of found.notFound) {
      notFound.push({ ...placeOf(name), name, spec: changed.get(name) ?? "" });
    }
  }
  result.outdated.push(...outdated.toSorted(byName));
  result.notFound.push(...notFound.toSorted(byName));
}

/** Sorts `list` by name from `start` on. */
function sortFrom(list: { name: string }[], start: number): void {
  list.splice(start, list.length - start, ...list.slice(start).toSorted(byName));
}

/** Checks a package.json (a git path, so with forward slashes), one section at a time. */
async function checkManifest(
  ncu: Ncu,
  config: Config,
  result: CheckResult,
  { root, base }: CheckOptions,
  manifest: string,
): Promise<void> {
  const text = inWorkingTree(root, manifest);
  const previousText = resolvedAtRevision(root, base, manifest);
  const current = parsing(manifest, () => manifestSpecs(text));
  const previous = parsing(`${manifest} at ${base}`, () => manifestSpecs(previousText));
  // A name in more than one section is reported with the section it's in.
  const sections = (name: string) =>
    MANIFEST_SECTIONS.filter((section) => current[section].has(name)).length;
  const names = new Set<string>();
  const [outdated, notFound] = [result.outdated.length, result.notFound.length];
  for (const section of MANIFEST_SECTIONS) {
    const changed = changedEntries(previous[section], current[section]).get("");
    if (changed === undefined) continue;
    // Moved from another section with the same spec: its version didn't
    // change. Not if it was already in this one, where its spec did.
    for (const [name, spec] of changed) {
      if (
        !previous[section].has(name) &&
        MANIFEST_SECTIONS.some((other) => previous[other].get(name) === spec)
      ) {
        changed.delete(name);
      }
    }
    if (changed.size === 0) continue;
    for (const name of changed.keys()) names.add(name);
    const placeOf = (name: string): Place =>
      sections(name) > 1 ? { file: manifest, section } : { file: manifest };
    const query = { packageFile: manifest, dep: NCU_DEP[section] };
    await checkFile(ncu, config, result, placeOf, query, changed);
  }
  if (names.size === 0) return;
  result.checked.set(manifest, [...names].toSorted());
  // Sorted by name across the sections too.
  sortFrom(result.outdated, outdated);
  sortFrom(result.notFound, notFound);
}

/**
 * Checks the catalogs, in CATALOGS' files and the `yarnrcs` above the project,
 * each on its own, so each entry is judged by its own spec.
 */
async function checkCatalogs(
  ncu: Ncu,
  config: Config,
  result: CheckResult,
  { root, base }: CheckOptions,
  yarnrcs: string[],
): Promise<void> {
  const above = yarnrcs.map((file): (typeof CATALOGS)[number] => [file, catalogSpecs]);
  for (const [file, specs] of [...CATALOGS, ...above]) {
    const catalog = parsing(file, () => specs(inWorkingTree(root, file)));
    const previousCatalog = parsing(`${file} at ${base}`, () =>
      specs(resolvedAtRevision(root, base, file)),
    );
    const catalogNames = changedNames(previousCatalog, catalog);
    if (catalogNames.length === 0) continue;
    // package.json's own dependencies are listed under its name.
    const isManifest = file === "package.json";
    result.checked.set(isManifest ? `${file} catalogs` : file, catalogNames);
    for (const [named, entries] of changedEntries(previousCatalog, catalog)) {
      // The default catalog's name is "".
      const name = named === "" && isManifest ? "default" : named;
      const place: Place = { file, ...(name === "" ? {} : { catalog: name }) };
      const query = { dependencies: entries, dep: "prod" } as const;
      await checkFile(ncu, config, result, () => place, query, entries);
    }
  }
}

const PACKAGE_MANAGER: Place = { file: "package.json", field: "packageManager" };

/**
 * Checks the package manager in the root package.json's packageManager, if
 * the change sets or changes it, against the newest release of its npm
 * package, with the cooldown as for dependencies. latest-or-bust.json
 * exempts it by its name (pnpm, yarn).
 */
async function checkPackageManager(
  ncu: Ncu,
  config: Config,
  result: CheckResult,
  { root, base }: CheckOptions,
): Promise<void> {
  const current = parsing("package.json", () =>
    packageManagerField(inWorkingTree(root, "package.json")),
  );
  const previous = parsing(`package.json at ${base}`, () =>
    packageManagerField(resolvedAtRevision(root, base, "package.json")),
  );
  // Corepack's hash isn't the version: a change to it alone changes nothing here.
  if (
    current === undefined ||
    (current.name === previous?.name && current.version === previous.version)
  ) {
    return;
  }
  const { field, name, version } = current;
  result.checked.set("package.json packageManager", [name]);
  const exemption = config.exempt.get(name);
  if (exemption !== undefined) result.exempted.push({ ...PACKAGE_MANAGER, name, ...exemption });
  if (exemption !== undefined && exemption.allow === undefined) return;
  const target = exemption?.allow === "minor" ? "minor" : "latest";
  const pkg = packageManagerPackage(current, target);
  const dependencies = new Map([[pkg, version]]);
  const found = await newerReleases(await ncu(), {
    dependencies,
    dep: "prod",
    names: [pkg],
    target,
  });
  const latest = found.upgrades.get(pkg);
  if (latest !== undefined) {
    result.outdated.push({
      ...PACKAGE_MANAGER,
      name,
      spec: field,
      latest: `${name}@${latest}`,
      ...(target === "minor" ? { allow: target } : {}),
    });
  }
  if (found.notFound.length > 0) result.notFound.push({ ...PACKAGE_MANAGER, name, spec: field });
}

/** Records what Node.js's releases say of a version file's spec. */
function recordNode(
  result: CheckResult,
  file: string,
  spec: string,
  verdict: NodeVerdict,
  allow?: "minor",
): void {
  const entry = { file, name: "node", spec };
  if ("notFound" in verdict) result.notFound.push(entry);
  if ("latest" in verdict) {
    result.outdated.push({
      ...entry,
      latest: verdict.latest,
      ...(allow === undefined ? {} : { allow }),
    });
  }
}

/**
 * Whether a version file names the version it named at the base. A symbolic
 * link (.nvmrc to .node-version, say) is compared by what the file it links
 * to says, as it's read in the working tree, or in a checkout that writes
 * links as files holding their target (Git for Windows' default), by that.
 */
function sameNodeSpec(root: string, base: string, file: string, spec: string): boolean {
  return (
    spec === nodeVersionSpec(atRevision(root, base, file)) ||
    spec === nodeVersionSpec(resolvedAtRevision(root, base, file))
  );
}

/**
 * Checks the Node.js version in .node-version and .nvmrc, each one the change
 * sets or changes, against Node.js's releases (read once, the first time
 * they're needed). latest-or-bust.json exempts it as "node".
 */
async function checkNode(
  config: Config,
  result: CheckResult,
  { root, base }: CheckOptions,
): Promise<void> {
  let releases: Promise<NodeRelease[]> | undefined;
  const exemption = config.exempt.get("node");
  for (const file of NODE_VERSION_FILES) {
    const spec = nodeVersionSpec(inWorkingTree(root, file));
    if (spec === undefined || sameNodeSpec(root, base, file, spec)) continue;
    result.checked.set(file, ["node"]);
    if (exemption !== undefined) result.exempted.push({ file, name: "node", ...exemption });
    // Exempt and not checked, it isn't read either: it may be what
    // latest-or-bust doesn't understand (system, >=26).
    if (exemption !== undefined && exemption.allow === undefined) continue;
    const parsed = parsing(file, () => parseNodeSpec(spec));
    // An alias for the newest release always is: no need to read the releases.
    if (parsed.kind === "newest") continue;
    const allow = exemption?.allow;
    recordNode(
      result,
      file,
      spec,
      judgeNode(parsed, await (releases ??= fetchNodeReleases()), allow),
      allow,
    );
  }
}

export async function check(options: CheckOptions): Promise<CheckResult> {
  const { root, base } = options;
  const result: CheckResult = { checked: new Map(), exempted: [], outdated: [], notFound: [] };
  // Through symbolic links, as the working tree is read.
  const before = (path: string) => resolvedAtRevision(root, base, path);
  const now = (path: string) => inWorkingTree(root, path);
  const config = parseConfig(now(CONFIG_FILE));

  const rootManifest = now("package.json");
  const workspace = now(PNPM_WORKSPACE);
  const previousWorkspace = before(PNPM_WORKSPACE);
  if (
    rootManifest === undefined &&
    workspace === undefined &&
    previousWorkspace === undefined &&
    before("package.json") === undefined
  ) {
    // Otherwise a project in a subfolder would pass without a check.
    throw new Error(
      `There's no package.json or ${PNPM_WORKSPACE} in ${root}, now or at ${base}: run latest-or-bust in the folder of the project to check`,
    );
  }
  const present = new Set(MARKER_FILES.filter((file) => existsSync(join(root, file))));
  // Only one with an [install] table says Bun installs the packages.
  if (present.has(BUNFIG) && !configuresInstall(now(BUNFIG))) present.delete(BUNFIG);
  const packageManager = parsing("package.json", () => detectPackageManager(rootManifest, present));
  const isPnpm = packageManager === "pnpm";
  // npm-check-updates reads the others' cooldowns itself, but not Bun's, nor
  // Yarn's without yarn.lock, or from above the project. Bun's is passed even
  // when unset: given none, npm-check-updates would take npm's min-release-age
  // from .npmrc, which Bun doesn't read.
  const cooldown =
    packageManager === "bun"
      ? bunCooldownAt(root)
      : packageManager === "yarn" && (!present.has("yarn.lock") || workingTree(root).folder !== ".")
        ? yarnCooldownAt(root)
        : undefined;
  const patterns = parsing(`the workspace packages in package.json or ${PNPM_WORKSPACE}`, () =>
    workspacePatterns(rootManifest, workspace),
  );
  const dirs = [
    ".",
    ...matchWorkspaces(patterns, packageDirectories(root, reachesOutside(patterns))),
  ];
  let pnpmConfigHome: string | undefined;
  let ncuOptions: Promise<NcuOptions> | undefined;
  const ncu: Ncu = () =>
    (ncuOptions ??= (async (): Promise<NcuOptions> => {
      pnpmConfigHome = isPnpm
        ? await defaultCooldownConfig(root, rootManifest, workspace)
        : undefined;
      return {
        root,
        packageManager,
        ...(cooldown === undefined ? {} : { cooldown }),
        ...(pnpmConfigHome === undefined ? {} : { pnpmConfigHome }),
      };
    })());
  try {
    for (const dir of dirs)
      await checkManifest(ncu, config, result, options, posix.join(dir, "package.json"));
    await checkCatalogs(
      ncu,
      config,
      result,
      options,
      packageManager === "yarn" ? yarnrcsAbove(root) : [],
    );
    await checkPackageManager(ncu, config, result, options);
    await checkNode(config, result, options);
  } finally {
    if (pnpmConfigHome !== undefined) rmSync(pnpmConfigHome, { recursive: true, force: true });
  }
  return result;
}
