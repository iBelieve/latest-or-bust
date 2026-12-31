// Which package manager a project uses, and the release-age cooldown of one
// whose setting npm-check-updates doesn't read itself (Bun's, and Yarn's
// without yarn.lock or from above the project). Pure functions over file
// contents and names, so the tests need no files.

import { parse } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { isRecord, parseManifest } from "./manifests.ts";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

/** A release-age cooldown: how old a release must be before it's installed. */
export interface Cooldown {
  minutes: number;
  /** Package names it doesn't apply to, or with `globs`, patterns of them. */
  exclude: string[];
  /**
   * Whether `exclude` holds glob patterns ("@types/*"), as Yarn's
   * npmPreapprovedPackages does, rather than names, as Bun's
   * minimumReleaseAgeExcludes does.
   */
  globs?: boolean;
}

const PACKAGE_MANAGERS: readonly string[] = ["npm", "pnpm", "yarn", "bun"];

const isPackageManager = (name: string): name is PackageManager => PACKAGE_MANAGERS.includes(name);

// The files at the root that tell, in this order: each one's lockfiles, then
// the config files only one of them reads. Yarn 1 writes yarn.lock too, and
// .yarnrc.yml is Yarn 2 and later's. bunfig.toml counts only when it
// configures installs (see configuresInstall).
const LOCKFILES: [file: string, packageManager: PackageManager][] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];
const CONFIG_FILES: [file: string, packageManager: PackageManager][] = [
  ["pnpm-workspace.yaml", "pnpm"],
  [".yarnrc.yml", "yarn"],
  ["bunfig.toml", "bun"],
];

/** The files `detectPackageManager` looks for at the root. */
export const MARKER_FILES: readonly string[] = [...LOCKFILES, ...CONFIG_FILES].map(
  ([file]) => file,
);

/**
 * The package manager a project uses: the one package.json's
 * `packageManager` names (as Corepack reads it, "pnpm@12.0.0"), else the
 * one whose lockfile, else config file, is at the root (`present`, out of
 * MARKER_FILES), else npm.
 */
export function detectPackageManager(
  rootManifest: string | undefined,
  present: ReadonlySet<string>,
): PackageManager {
  const field = parseManifest(rootManifest)["packageManager"];
  if (typeof field === "string") {
    const name = field.split("@", 1)[0] ?? "";
    if (isPackageManager(name)) return name;
  }
  for (const [file, packageManager] of [...LOCKFILES, ...CONFIG_FILES]) {
    if (present.has(file)) return packageManager;
  }
  return "npm";
}

// bunfig.toml's [install] table, or {} without one.
function installTable(bunfig: string | undefined): Record<string, unknown> {
  const install = bunfig === undefined ? undefined : parse(bunfig)["install"];
  return isRecord(install) ? install : {};
}

/**
 * Whether a bunfig.toml may configure Bun's package manager: has an
 * `[install]` table. One without configures only Bun's runtime or test runner
 * (a project can run `bun test` and install with npm), so it doesn't say Bun
 * installs. One that isn't TOML may, so it counts: in a Bun project, reading
 * its cooldown then says what's wrong with it.
 */
export function configuresInstall(bunfig: string | undefined): boolean {
  if (bunfig === undefined) return false;
  try {
    return isRecord(parse(bunfig)["install"]);
  } catch {
    return true;
  }
}

/**
 * Bun's release-age cooldown, from the `[install]` table of bunfig.toml
 * files, the project's first and then the global one: `minimumReleaseAge`
 * (seconds) and `minimumReleaseAgeExcludes` (package names it doesn't apply
 * to), each from the first file that sets it, as Bun merges them.
 * Undefined when no file sets minimumReleaseAge; throws if they aren't a
 * number and a list of names.
 */
export function bunCooldown(...bunfigs: (string | undefined)[]): Cooldown | undefined {
  const installs = bunfigs.map(installTable);
  const setting = (key: string): unknown =>
    installs.find((install) => install[key] !== undefined)?.[key];
  const seconds = setting("minimumReleaseAge");
  if (seconds === undefined) return undefined;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    throw new Error("install.minimumReleaseAge must be a number of seconds");
  }
  const exclude = setting("minimumReleaseAgeExcludes") ?? [];
  if (!Array.isArray(exclude) || !exclude.every((name) => typeof name === "string")) {
    throw new Error("install.minimumReleaseAgeExcludes must be a list of package names");
  }
  return { minutes: seconds / 60, exclude };
}

// A duration as npm-check-updates reads npmMinimalAgeGate's: "3d", "12h", "30m".
const DURATION = /^(\d+(?:\.\d+)?)(d|h|m)$/;
const DURATION_MINUTES: Record<string, number> = { d: 24 * 60, h: 60, m: 1 };

// npmMinimalAgeGate in minutes, if it's a positive number of them or duration.
function gateMinutes(gate: unknown): number | undefined {
  if (typeof gate === "number") return Number.isFinite(gate) && gate > 0 ? gate : undefined;
  const match = typeof gate === "string" ? DURATION.exec(gate) : null;
  const [, amount, unit] = match ?? [];
  if (amount === undefined || unit === undefined) return undefined;
  const minutes = Number(amount) * (DURATION_MINUTES[unit] ?? 0);
  return minutes > 0 ? minutes : undefined;
}

// A .yarnrc.yml's settings; none without one, or for one that isn't YAML.
function yarnSettings(yarnrc: string | undefined): Record<string, unknown> {
  try {
    const config: unknown = yarnrc === undefined ? undefined : parseYaml(yarnrc);
    return isRecord(config) ? config : {};
  } catch {
    return {};
  }
}

/** Whether a .yarnrc.yml sets npmMinimalAgeGate at all, be it to 0 for no cooldown. */
export function setsAgeGate(yarnrc: string | undefined): boolean {
  return yarnSettings(yarnrc)["npmMinimalAgeGate"] !== undefined;
}

/** A .yarnrc.yml's npmPreapprovedPackages: names or globs npmMinimalAgeGate doesn't apply to. */
export function preapprovedPackages(yarnrc: string | undefined): string[] {
  const preapproved = yarnSettings(yarnrc)["npmPreapprovedPackages"];
  return Array.isArray(preapproved)
    ? preapproved.filter((name): name is string => typeof name === "string")
    : [];
}

/**
 * Yarn's release-age cooldown, from .yarnrc.yml files, the project's first
 * and then the home directory's, read as npm-check-updates reads them next to
 * a lockfile: `npmMinimalAgeGate` (minutes, or a duration such as "3d") and
 * `npmPreapprovedPackages` (names or globs it doesn't apply to), both from
 * the first file whose gate is positive. A file that isn't YAML is passed
 * over, as it is there. Undefined when no file sets a gate.
 */
export function yarnCooldown(...yarnrcs: (string | undefined)[]): Cooldown | undefined {
  for (const yarnrc of yarnrcs) {
    const minutes = gateMinutes(yarnSettings(yarnrc)["npmMinimalAgeGate"]);
    if (minutes === undefined) continue;
    return { minutes, exclude: preapprovedPackages(yarnrc), globs: true };
  }
  return undefined;
}

/** package.json's packageManager, when it names a package manager latest-or-bust knows at a version. */
interface PackageManagerField {
  /** The whole field, "pnpm@12.0.0+sha512.…". */
  field: string;
  name: PackageManager;
  /** The version, without Corepack's "+<hash>". */
  version: string;
}

/**
 * The root package.json's `packageManager`, if it names npm, pnpm, Yarn or
 * Bun at a version (as Corepack reads it, "pnpm@12.0.0", maybe with
 * "+sha512.<hash>"); undefined for anything else, such as a URL.
 */
export function packageManagerField(
  rootManifest: string | undefined,
): PackageManagerField | undefined {
  const field = parseManifest(rootManifest)["packageManager"];
  if (typeof field !== "string") return undefined;
  const match = /^([a-z]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+.*)?$/.exec(field);
  const [, name = "", version = ""] = match ?? [];
  return isPackageManager(name) ? { field, name, version } : undefined;
}

/**
 * The npm package a package manager's releases are published as, as
 * Corepack fetches them: Yarn 2 and later's are @yarnpkg/cli-dist, Yarn 1's
 * yarn. A Yarn 1 project is asked about the newest Yarn, unless `target` is
 * "minor", the newest Yarn 1.
 */
export function packageManagerPackage(
  { name, version }: PackageManagerField,
  target: "latest" | "minor",
): string {
  if (name !== "yarn") return name;
  return target === "minor" && version.startsWith("1.") ? "yarn" : "@yarnpkg/cli-dist";
}
