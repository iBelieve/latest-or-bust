// Which project the command checks, by the folder it runs in.

import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { findProject } from "../src/project.ts";
import { createRepository, type Repository } from "./fixtures.ts";

let repo: Repository;
beforeEach(() => (repo = createRepository()));
afterEach(() => repo.remove());

/** The folder of the project found from `folder`, both relative to the top. */
function projectFrom(folder: string): string {
  const cwd = join(repo.root, folder);
  mkdirSync(cwd, { recursive: true });
  const project = findProject(cwd);
  assert.equal(realpathSync(project.root), realpathSync(join(repo.root, project.folder)));
  return project.folder;
}

describe("findProject", () => {
  it("finds the project at the top, from there or a folder below", () => {
    repo.write({ "package.json": {} });
    assert.equal(projectFrom("."), ".");
    assert.equal(projectFrom("docs/guide"), ".");
  });

  it("finds the project in a subfolder, from there or a folder below", () => {
    repo.write({ "sites/web/package.json": {} });
    assert.equal(projectFrom("sites/web"), "sites/web");
    assert.equal(projectFrom("sites/web/src/pages"), "sites/web");
  });

  it("finds the project in a folder whose name starts or ends with a space", () => {
    repo.write({ "package.json": {}, " web/package.json": {}, "web /package.json": {} });
    assert.equal(projectFrom(" web"), " web");
    assert.equal(projectFrom("web "), "web ");
  });

  it("finds a subfolder's own project, though there's another at the top", () => {
    repo.write({ "package.json": { workspaces: ["packages/*"] }, "web/package.json": {} });
    assert.equal(projectFrom("web"), "web");
  });

  it("finds the workspace a package is in", () => {
    repo.write({
      "package.json": {},
      "npm/package.json": { workspaces: ["packages/**"] },
      // Between the two, and doesn't take it in.
      "npm/packages/package.json": {},
      "npm/packages/a/package.json": {},
      "pnpm/pnpm-workspace.yaml": "packages: [apps/*, '!apps/old']\n",
      "pnpm/apps/b/package.json": {},
      "pnpm/apps/old/package.json": {},
    });
    assert.equal(projectFrom("npm/packages/a/src"), "npm");
    assert.equal(projectFrom("pnpm/apps/b"), "pnpm");
    assert.equal(projectFrom("pnpm/apps/old"), "pnpm/apps/old");
  });

  it("takes a folder with a workspace of its own as a project, whatever is above it", () => {
    repo.write({
      "package.json": { workspaces: ["*"] },
      "a/package.json": {},
      "a/pnpm-workspace.yaml": "minimumReleaseAge: 1440\n",
      "b/package.json": { workspaces: ["packages/*"] },
      "c/package.json": {},
    });
    assert.equal(projectFrom("a"), "a");
    assert.equal(projectFrom("b"), "b");
    assert.equal(projectFrom("c"), ".");
  });

  it("falls back to the top when there's no project", () => {
    assert.equal(projectFrom("docs"), ".");
  });

  it("names the folder of a file it can't parse", () => {
    repo.write({ "web/package.json": "{" });
    assert.throws(() => projectFrom("web"), /Can't parse .*package\.json .* in .*web/);
  });
});
