// The git side: the base revision to compare with, and files at that revision
// or in the working tree. `root` is the project's root, which may be a
// subfolder of the repository, and paths are relative to it: git runs there,
// and takes them (and gives them back) that way.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

/** The repository git finds from `cwd` with `env`, or undefined if there's none. */
function gitDirectory(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const args = ["rev-parse", "--absolute-git-dir"];
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  return result.status === 0 ? result.stdout : undefined;
}

/** What gitEnvironment worked out, by folder, so a run asks git only once. */
const environments = new Map<string, NodeJS.ProcessEnv>();

/**
 * The environment git runs in, in `cwd`. In a linked worktree, git gives its
 * hooks a GIT_DIR, and with that but no GIT_WORK_TREE it takes the folder it
 * runs in for the top of the working tree, so a subfolder's files would be
 * compared with the top's. Left out, git finds both from the folder. It's
 * kept when git wouldn't find the repository it names that way (a working
 * tree without a .git, whose repository is elsewhere).
 */
function gitEnvironment(cwd: string): NodeJS.ProcessEnv {
  const { GIT_DIR: dir, ...rest } = process.env;
  if (dir === undefined || rest["GIT_WORK_TREE"] !== undefined) return process.env;
  let env = environments.get(cwd);
  if (env === undefined) {
    // Undefined if GIT_DIR is relative to another folder (".git", from the top).
    const named = gitDirectory(cwd, process.env);
    env = named === undefined || named === gitDirectory(cwd, rest) ? rest : process.env;
    environments.set(cwd, env);
  }
  return env;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: gitEnvironment(cwd),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryGit(cwd: string, args: string[]): string | undefined {
  const result = spawnSync("git", args, { cwd, env: gitEnvironment(cwd), encoding: "utf8" });
  // Git didn't run at all (it isn't installed, say): that's no answer, so
  // don't pass it off as "not a repository" or "no such revision".
  if (result.error !== undefined) throw result.error;
  // Only the newline: a folder's name can start or end with a space.
  return result.status === 0 ? result.stdout.replace(/\r?\n$/, "") : undefined;
}

/** `folder`'s path in its repository, with forward slashes; "" for the top. */
export function pathInRepository(folder: string): string {
  // "web/", or nothing at the top.
  const prefix = tryGit(folder, ["rev-parse", "--show-prefix"]);
  if (prefix === undefined) throw new Error(`${folder} isn't in a git repository`);
  return prefix.replace(/\/$/, "");
}

/** Resolves `revision` to a commit, or fails: an unknown base must not make every dependency look new. */
export function resolveCommit(root: string, revision: string): string {
  const commit = tryGit(root, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
  if (commit === undefined) {
    throw new Error(`Unknown base revision ${revision} (in a shallow clone, fetch it first)`);
  }
  return commit;
}

/**
 * The default base: where HEAD branched from the remote's default branch
 * (origin/HEAD, else origin/main or origin/master).
 */
export function defaultBase(root: string): string {
  const candidates = [
    tryGit(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]),
    "origin/main",
    "origin/master",
  ];
  for (const branch of candidates) {
    if (branch === undefined) continue;
    const base = tryGit(root, ["merge-base", branch, "HEAD"]);
    if (base !== undefined) return base;
  }
  throw new Error(
    "Can't find where HEAD branched from origin's default branch; pass the base revision to compare with",
  );
}

/** Where `a` and `b` branched apart, or undefined if git can't tell (in a shallow clone, say). */
export function mergeBase(root: string, a: string, b: string): string | undefined {
  return tryGit(root, ["merge-base", a, b]);
}

/**
 * A commit's parents. Read from the commit itself, since a shallow clone
 * (actions/checkout's default) hides the parents it didn't fetch.
 */
export function parents(root: string, commit: string): string[] {
  // The header ends at the first blank line; the message after it could hold anything.
  const [header] = git(root, ["cat-file", "commit", commit]).split("\n\n", 1);
  return [...header.matchAll(/^parent ([0-9a-f]+)$/gm)].map((match) => match[1]);
}

/** Makes sure `commit` is here, fetching it from origin if it isn't (into a shallow clone, say). */
export function ensureCommit(root: string, commit: string): void {
  if (tryGit(root, ["cat-file", "-e", `${commit}^{commit}`]) !== undefined) return;
  const fetch = spawnSync("git", ["fetch", "--quiet", "--no-tags", "--depth=1", "origin", commit], {
    cwd: root,
    env: gitEnvironment(root),
    encoding: "utf8",
  });
  if (fetch.error !== undefined) throw fetch.error;
  if (fetch.status !== 0) {
    // Git's own reason (no access, say), so it's not a guess.
    const reason = fetch.stderr.trim();
    throw new Error(
      `Can't fetch ${commit} from origin; fetch it first (with actions/checkout's fetch-depth: 2, say), or pass the base revision`,
      reason === "" ? {} : { cause: reason },
    );
  }
}

/** A file's contents at `commit`, or undefined if it didn't exist there. */
export function atRevision(root: string, commit: string, path: string): string | undefined {
  // "./": relative to the root, where git runs, not to the top of the repository.
  const file = `${commit}:./${path}`;
  if (tryGit(root, ["cat-file", "-e", file]) === undefined) return undefined;
  return git(root, ["show", file]);
}

/** The most symbolic links followed in a row, as Linux follows them. */
const MAX_LINKS = 40;

/**
 * A file's contents at `commit`, following symbolic links within the
 * repository as reading the working tree follows them (.nvmrc linked to
 * .node-version, or to the one at the top of the repository, say); undefined
 * if there's no such file, or a link leads out of the repository or round in
 * a loop.
 */
export function resolvedAtRevision(root: string, commit: string, path: string): string | undefined {
  let target = path;
  for (let links = 0; links <= MAX_LINKS; links++) {
    // "<mode> blob <object>\t<path>", or nothing if there's no such file (an
    // error if it's outside the repository).
    const entry = tryGit(root, ["ls-tree", commit, "--", target]) ?? "";
    const [, mode, object] = /^(\d+) blob ([0-9a-f]+)\t/.exec(entry) ?? [];
    if (mode === undefined || object === undefined) return undefined;
    const contents = git(root, ["cat-file", "blob", object]);
    if (mode !== "120000") return contents;
    target = posix.join(posix.dirname(target), contents);
    if (posix.isAbsolute(contents)) return undefined;
  }
  return undefined;
}

/** A file's contents in the working tree, or undefined if it doesn't exist. */
export function inWorkingTree(root: string, path: string): string | undefined {
  const file = join(root, path);
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

/**
 * The directories, other than the root, holding a package.json that git
 * tracks or would track (untracked but not ignored), with forward slashes,
 * leaving out node_modules. Those under the root, or with `outside`, in the
 * rest of the repository too ("../shared").
 */
export function packageDirectories(root: string, outside = false): string[] {
  const files = git(root, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    outside ? ":(top,glob)**/package.json" : "*/package.json",
    // Left out by git, not after: in a repository that doesn't ignore
    // node_modules, their package.json files could overflow the output buffer.
    `:(${outside ? "top," : ""}exclude,glob)**/node_modules/**`,
  ]);
  const dirs = new Set<string>();
  for (const file of files.split("\0")) {
    if (posix.basename(file) === "package.json") dirs.add(posix.dirname(file));
  }
  dirs.delete(".");
  return [...dirs];
}
