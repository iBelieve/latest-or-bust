// Finds the dependencies a change adds, or whose version it changes, by
// comparing manifests before and after it: each package.json and the catalogs
// in pnpm-workspace.yaml, .yarnrc.yml and the root package.json. Pure
// functions over file contents, so the tests need neither git nor a registry.

import { posix } from "node:path";
import { parse } from "yaml";

export const PNPM_WORKSPACE = "pnpm-workspace.yaml";

/** Runs `read`, which parses a file, naming the file and revision if it isn't valid. */
export function parsing<T>(where: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new Error(`Can't parse ${where}`, { cause: error });
  }
}

/** Dependency name to version spec. */
export type Specs = Map<string, string>;

// Sections of package.json whose versions get installed. peerDependencies are
// left out: they're deliberately wide ranges, not what gets installed.
export const MANIFEST_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
] as const;

export type Section = (typeof MANIFEST_SECTIONS)[number];

/** A package.json's version specs, by section. */
type ManifestSpecs = Record<Section, Specs>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addStrings(specs: Specs, section: unknown, prefix = ""): void {
  if (!isRecord(section)) return;
  for (const [name, spec] of Object.entries(section)) {
    if (typeof spec === "string") specs.set(prefix + name, spec);
  }
}

/** A package.json's top-level object; empty when the file doesn't exist. */
export function parseManifest(text: string | undefined): Record<string, unknown> {
  if (text === undefined) return {};
  const manifest: unknown = JSON.parse(text);
  return isRecord(manifest) ? manifest : {};
}

function parseWorkspace(text: string | undefined): Record<string, unknown> {
  if (text === undefined) return {};
  const workspace: unknown = parse(text);
  return isRecord(workspace) ? workspace : {};
}

/**
 * The version specs in a package.json, by section, so a name in more than
 * one section is compared in each; empty when the file doesn't exist.
 */
export function manifestSpecs(text: string | undefined): ManifestSpecs {
  const manifest = parseManifest(text);
  const sectionSpecs = (section: Section): Specs => {
    const specs: Specs = new Map();
    addStrings(specs, manifest[section]);
    return specs;
  };
  return {
    dependencies: sectionSpecs("dependencies"),
    devDependencies: sectionSpecs("devDependencies"),
    optionalDependencies: sectionSpecs("optionalDependencies"),
  };
}

// Adds the entries of a default `catalog` and named `catalogs`: the default
// catalog's keyed by name, a named catalog's by "name:package", so a change to
// any of them counts.
function addCatalogs(specs: Specs, source: unknown): void {
  if (!isRecord(source)) return;
  addStrings(specs, source["catalog"]);
  const named = source["catalogs"];
  if (isRecord(named)) {
    for (const [catalog, entries] of Object.entries(named)) {
      addStrings(specs, entries, `${catalog}:`);
    }
  }
}

/**
 * The version specs in a YAML file's default catalog (`catalog`) and named
 * catalogs (`catalogs`): pnpm's pnpm-workspace.yaml or Yarn's .yarnrc.yml.
 * The default catalog's are keyed by name, a named catalog's by
 * "catalog:name", so a change to any of them counts.
 */
export function catalogSpecs(text: string | undefined): Specs {
  const specs: Specs = new Map();
  addCatalogs(specs, parseWorkspace(text));
  return specs;
}

/**
 * The version specs in a package.json's catalogs, where Bun keeps them: at
 * the top level, or in the `workspaces` object. Keyed as catalogSpecs's are.
 */
export function manifestCatalogSpecs(text: string | undefined): Specs {
  const manifest = parseManifest(text);
  const specs: Specs = new Map();
  addCatalogs(specs, manifest);
  addCatalogs(specs, manifest["workspaces"]);
  return specs;
}

function strings(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`${where} must be a list of paths or globs`);
  }
  return value;
}

/**
 * The workspace package patterns: pnpm-workspace.yaml's `packages`, and the
 * root package.json's `workspaces` (npm, Yarn and Bun), either a list or an
 * object with a `packages` list.
 */
export function workspacePatterns(
  rootManifest: string | undefined,
  pnpmWorkspace: string | undefined,
): string[] {
  const workspaces = parseManifest(rootManifest)["workspaces"];
  return [
    ...strings(parseWorkspace(pnpmWorkspace)["packages"], `${PNPM_WORKSPACE}'s packages`),
    ...strings(
      isRecord(workspaces) ? workspaces["packages"] : workspaces,
      "package.json's workspaces",
    ),
  ];
}

const normalize = (pattern: string): string =>
  posix.normalize(pattern).replace(/^\.\//, "").replace(/\/+$/, "");

/** Whether a workspace pattern takes in packages outside the root's folder ("../shared"), as pnpm allows. */
export function reachesOutside(patterns: string[]): boolean {
  return patterns.some((pattern) => normalize(pattern).startsWith("../"));
}

// Matched as npm and pnpm do, by the package.json under each: so
// "packages/**" takes in "packages" itself too.
const matchesAny = (dir: string, globs: string[]): boolean =>
  globs.some((glob) => posix.matchesGlob(`${dir}/package.json`, `${glob}/package.json`));

/**
 * The directories, out of `candidates` (relative to the root, with forward
 * slashes), that the workspace patterns take in: those matching a pattern
 * and no "!" exclusion. Sorted.
 */
export function matchWorkspaces(patterns: string[], candidates: string[]): string[] {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) exclude.push(normalize(pattern.slice(1)));
    else include.push(normalize(pattern));
  }
  return candidates
    .filter((dir) => matchesAny(dir, include) && !matchesAny(dir, exclude))
    .toSorted();
}

// A version, range or dist-tag, as opposed to a spec that doesn't name a
// registry version: a protocol ("catalog:", "workspace:*", "link:../x",
// "npm:other@1", a git or tarball URL), a GitHub "owner/repo", an scp-style
// git remote ("git@host:repo"), a path or a tarball. None of those can be
// looked up, and a catalog's own entries are checked where they're defined.
function isRegistrySpec(spec: string): boolean {
  return !/[:/\\]/.test(spec) && !/\.(tgz|tar|tar\.gz)$/i.test(spec);
}

/**
 * The dependencies that `head` adds or changes the version of, by catalog:
 * each catalog's name ("" for the default catalog, and for a package.json)
 * to its changed entries, keyed by the bare package name. Removed
 * dependencies and non-registry specs are left out.
 */
export function changedEntries(base: Specs, head: Specs): Map<string, Specs> {
  const changed = new Map<string, Specs>();
  for (const [key, spec] of head) {
    if (base.get(key) === spec || !isRegistrySpec(spec)) continue;
    // A package name can't hold a ":", but a catalog's name can
    // ("catalog:react:17"), so the prefix is whatever precedes the last one.
    const colon = key.lastIndexOf(":");
    const catalog = colon === -1 ? "" : key.slice(0, colon);
    const entries = changed.get(catalog) ?? new Map<string, string>();
    entries.set(key.slice(colon + 1), spec);
    changed.set(catalog, entries);
  }
  return changed;
}

/**
 * The names of dependencies that `head` adds or changes the version of,
 * sorted. Removed dependencies and non-registry specs are left out. Catalog
 * keys of the form "catalog:name" come back as the bare package name.
 */
export function changedNames(base: Specs, head: Specs): string[] {
  const names = new Set<string>();
  for (const entries of changedEntries(base, head).values()) {
    for (const name of entries.keys()) names.add(name);
  }
  return [...names].toSorted();
}
