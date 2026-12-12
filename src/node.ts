// The Node.js version a project names in .node-version or .nvmrc, and whether
// it's the newest: the newest release of the newest LTS line, or of a newer
// line (a Current release, before it becomes LTS). Pure functions over file
// contents and Node.js's list of releases (index.json, the list nvm and
// actions/setup-node read), so the tests need no network, but for
// fetchNodeReleases.

import { isRecord } from "./manifests.ts";

/** The files at the root that name the Node.js version, as actions/setup-node's node-version-file, nvm and others read them. */
export const NODE_VERSION_FILES: readonly string[] = [".node-version", ".nvmrc"];

/** Where Node.js's releases are listed, unless NODEJS_ORG_MIRROR says otherwise. */
const NODE_DIST = "https://nodejs.org/dist";

export interface NodeRelease {
  /** Major, minor and patch. */
  version: [number, number, number];
  /** The LTS line's codename, in lowercase ("krypton"); undefined for a Current release. */
  lts?: string;
}

/** How a version file names Node.js. */
type NodeSpec =
  /** An alias for the newest release, or the newest LTS one: node, latest, stable, lts/*. */
  | { kind: "newest" }
  /** An LTS line by codename ("lts/krypton"), or one counted back from the newest ("lts/-1"). */
  | { kind: "lts"; line: string }
  /**
   * A version, or a line of them: `numbers` are the parts given (1 to 3),
   * `prefix` the "v" before them, if any, and `wildcards` what follows
   * them (".x", ".x.x", or "").
   */
  | { kind: "version"; prefix: string; numbers: number[]; wildcards: string };

/** What a version file's spec comes to: the newest, or not (and what is), or no such release. */
export type NodeVerdict = { newest: true } | { latest: string } | { notFound: true };

const NEWEST_ALIASES = new Set(["node", "latest", "current", "stable", "lts/*", "lts-latest"]);
const VERSION = /^(v?)(\d+(?:\.\d+){0,2})((?:\.[xX*])*)$/;
const LTS = /^lts\/([a-z]+|-\d+)$/;

/**
 * The version a version file names: its first line that isn't blank or a
 * comment (nvm allows "#" comments in .nvmrc), without a trailing comment;
 * undefined if there's no file or no such line.
 */
export function nodeVersionSpec(text: string | undefined): string | undefined {
  for (const line of text?.split(/\r?\n/) ?? []) {
    const spec = line.replace(/#.*/, "").trim();
    if (spec !== "") return spec;
  }
  return undefined;
}

/** Parses a version file's spec; throws if it isn't one latest-or-bust understands. */
export function parseNodeSpec(spec: string): NodeSpec {
  const lower = spec.toLowerCase();
  if (NEWEST_ALIASES.has(lower)) return { kind: "newest" };
  const lts = LTS.exec(lower);
  if (lts?.[1] !== undefined) return { kind: "lts", line: lts[1] };
  const [, prefix = "", numbers = "", wildcards = ""] = VERSION.exec(spec) ?? [];
  const parts = numbers.split(".").map(Number);
  const wildcardCount = wildcards.split(".").length - 1;
  if (numbers === "" || parts.length + wildcardCount > 3) {
    throw new Error(
      `"${spec}" isn't a Node.js version latest-or-bust understands: name a version (26, 26.1 or 26.1.0, with or without "v" or ".x") or an alias (node, lts/*, lts/<codename>)`,
    );
  }
  return { kind: "version", prefix, numbers: parts, wildcards };
}

/** Compares versions, newest first. */
const newestFirst = (a: NodeRelease, b: NodeRelease): number =>
  b.version[0] - a.version[0] || b.version[1] - a.version[1] || b.version[2] - a.version[2];

function parseRelease(entry: unknown): NodeRelease | undefined {
  if (!isRecord(entry) || typeof entry["version"] !== "string") return undefined;
  // Prereleases (v27.0.0-alpha.1, v27.0.0-rc.1) aren't releases.
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(entry["version"]);
  if (match === null) return undefined;
  const version: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const lts = entry["lts"];
  return typeof lts === "string" && lts !== "" ? { version, lts: lts.toLowerCase() } : { version };
}

/** The releases in Node.js's index.json, newest first, without prereleases; throws if it isn't a list of them. */
export function nodeReleases(index: unknown): NodeRelease[] {
  if (!Array.isArray(index)) throw new Error("Node.js's index.json isn't a list of releases");
  return index
    .map(parseRelease)
    .filter((entry) => entry !== undefined)
    .toSorted(newestFirst);
}

/** Node.js's releases, newest first, from NODEJS_ORG_MIRROR's index.json, else nodejs.org's. */
export async function fetchNodeReleases(
  env: NodeJS.ProcessEnv = process.env,
): Promise<NodeRelease[]> {
  const mirror = env["NODEJS_ORG_MIRROR"] || NODE_DIST;
  const url = `${mirror.replace(/\/+$/, "")}/index.json`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return nodeReleases(await response.json());
  } catch (error) {
    throw new Error(`Can't read Node.js's releases from ${url}`, { cause: error });
  }
}

/** `spec` with the version's numbers replaced by `release`'s, as many as it gives. */
function format(spec: Extract<NodeSpec, { kind: "version" }>, release: NodeRelease): string {
  const numbers = release.version.slice(0, spec.numbers.length).join(".");
  return `${spec.prefix}${numbers}${spec.wildcards}`;
}

/** Whether `release` is one `spec` names: its numbers start with the spec's. */
const matches = (spec: Extract<NodeSpec, { kind: "version" }>, release: NodeRelease): boolean =>
  spec.numbers.every((number, index) => release.version[index] === number);

/**
 * The oldest major version that counts as current: the newest LTS line's,
 * else (with no LTS release at all) the newest release's.
 */
function oldestCurrentMajor(releases: NodeRelease[]): number | undefined {
  return (releases.find((entry) => entry.lts !== undefined) ?? releases[0])?.version[0];
}

function judgeVersion(
  spec: Extract<NodeSpec, { kind: "version" }>,
  releases: NodeRelease[],
  allow: "minor" | undefined,
): NodeVerdict {
  const [major = 0] = spec.numbers;
  const oldest = allow === "minor" ? major : oldestCurrentMajor(releases);
  if (oldest !== undefined && major < oldest) {
    // Behind: the newest release of the oldest line that's current.
    const newest = releases.find((entry) => entry.version[0] === oldest);
    if (newest !== undefined) return { latest: format(spec, newest) };
  }
  if (!releases.some((entry) => matches(spec, entry))) return { notFound: true };
  // The newest release of its own line, which it must name, as far as it goes.
  const newest = releases.find((entry) => entry.version[0] === major);
  return newest === undefined || matches(spec, newest)
    ? { newest: true }
    : { latest: format(spec, newest) };
}

function judgeLts(line: string, releases: NodeRelease[], allow: "minor" | undefined): NodeVerdict {
  // The LTS lines' codenames, newest first.
  const lines = [...new Set(releases.flatMap(({ lts }) => (lts === undefined ? [] : [lts])))];
  const back = line.startsWith("-") ? Number(line.slice(1)) : undefined;
  const known = back === undefined ? lines.includes(line) : back < lines.length;
  if (!known) return { notFound: true };
  if (line === lines[0] || back === 0 || allow === "minor") return { newest: true };
  // Counted back, it's put as lts/*; by codename, by the newest one's.
  return { latest: back === undefined ? `lts/${lines[0] ?? ""}` : "lts/*" };
}

/**
 * Whether `spec` names the newest Node.js release, of the newest LTS line or
 * a newer one, as far as it goes ("26" names any 26.x; "26.1.0" must be the
 * newest 26.x). With `allow` "minor", it may stay on its own line, but must
 * name that line's newest release. Releases are newest first.
 */
export function judgeNode(spec: NodeSpec, releases: NodeRelease[], allow?: "minor"): NodeVerdict {
  if (spec.kind === "newest") return releases.length > 0 ? { newest: true } : { notFound: true };
  if (spec.kind === "lts") return judgeLts(spec.line, releases, allow);
  return judgeVersion(spec, releases, allow);
}
