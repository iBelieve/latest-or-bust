// Which project to check: the one the command runs in, which may be in a
// subfolder of its repository (a website in web/ beside apps in other
// languages, say).

import { join, posix } from "node:path";
import { inWorkingTree, workingTree } from "./git.ts";
import { matchWorkspaces, parsing, PNPM_WORKSPACE, workspacePatterns } from "./manifests.ts";

/** The project's root folder, and where it is in the repository. */
interface Project {
  root: string;
  /** Relative to the top of the repository, with forward slashes; "." for the top itself. */
  folder: string;
}

/** `dir` and the folders above it, up to ".", the top. */
export function upFrom(dir: string): string[] {
  return dir === "." ? ["."] : [dir, ...upFrom(posix.dirname(dir))];
}

/**
 * The project `cwd` is in: the nearest folder, from there up to the top of the
 * repository, with a package.json or pnpm-workspace.yaml, or the workspace
 * above that one takes it in as a package of. A folder with a workspace of
 * its own (pnpm-workspace.yaml, which can hold just settings, or `workspaces`)
 * is a project whatever is above it, as it is to pnpm. The top of the
 * repository if there's none.
 */
export function findProject(cwd: string): Project {
  const { top, folder: start } = workingTree(cwd);
  let nearest: string | undefined;
  for (const folder of upFrom(start)) {
    const manifest = inWorkingTree(top, posix.join(folder, "package.json"));
    const workspace = inWorkingTree(top, posix.join(folder, PNPM_WORKSPACE));
    if (manifest === undefined && workspace === undefined) continue;
    const patterns = parsing(
      `the workspace packages in package.json or ${PNPM_WORKSPACE} in ${join(top, folder)}`,
      () => workspacePatterns(manifest, workspace),
    );
    if (nearest === undefined) {
      nearest = folder;
      if (workspace !== undefined || patterns.length > 0) break;
    } else if (matchWorkspaces(patterns, [posix.relative(folder, nearest)]).length > 0) {
      nearest = folder;
      break;
    }
  }
  const folder = nearest ?? ".";
  return { root: join(top, folder), folder };
}
