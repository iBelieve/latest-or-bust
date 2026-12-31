// End to end through git and npm-check-updates, against a fake registry.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, beforeEach, afterEach, describe, it } from "node:test";
import { check, type CheckResult } from "../src/check.ts";
import { resolvedAtRevision } from "../src/git.ts";
import {
  createRepository,
  startNodeDist,
  startRegistry,
  type Registry,
  type Repository,
} from "./fixtures.ts";

let registry: Registry;
// Node.js's releases, at NODEJS_ORG_MIRROR.
let nodeDist: Registry;
const savedMirror = process.env["NODEJS_ORG_MIRROR"];
let repo: Repository;
// pnpm's global config dir is XDG_CONFIG_HOME/pnpm, and Bun's global
// bunfig.toml is XDG_CONFIG_HOME/.bunfig.toml: a throwaway one, so the
// machine's doesn't change what the tests find.
let configHome: string;
const savedConfigHome = process.env["XDG_CONFIG_HOME"];

before(async () => {
  configHome = mkdtempSync(join(tmpdir(), "latest-or-bust-config-"));
  process.env["XDG_CONFIG_HOME"] = configHome;
  registry = await startRegistry({
    // The newest, 1.3.0, is younger than the 1-day cooldowns below.
    foo: [
      ["1.0.0", 30],
      ["1.1.0", 20],
      ["1.2.0", 10],
      ["1.3.0", 0.1],
    ],
    "@scope/bar": [
      ["1.0.0", 30],
      ["2.0.0", 5],
    ],
    baz: [["3.0.0", 5]],
    // Its only release is younger than the cooldowns.
    fresh: [["1.0.0", 0.1]],
    // Its newest is younger than the cooldowns.
    hot: [
      ["1.0.0", 30],
      ["1.1.0", 0.1],
    ],
    // The package managers', each newest younger than the cooldowns.
    pnpm: [
      ["12.19.0", 30],
      ["12.20.0", 10],
      ["12.21.0", 0.1],
    ],
    "@yarnpkg/cli-dist": [
      ["4.11.0", 30],
      ["4.12.0", 10],
      ["4.13.0", 0.1],
    ],
    yarn: [
      ["1.22.21", 30],
      ["1.22.22", 10],
    ],
  });
  nodeDist = await startNodeDist([
    ["v24.11.1", "Krypton"],
    ["v24.12.0", "Krypton"],
    ["v26.1.0", "Lithium"],
    ["v26.2.0", "Lithium"],
    ["v27.0.0"],
  ]);
  process.env["NODEJS_ORG_MIRROR"] = nodeDist.url;
});

after(async () => {
  await registry.close();
  await nodeDist.close();
  if (savedMirror === undefined) delete process.env["NODEJS_ORG_MIRROR"];
  else process.env["NODEJS_ORG_MIRROR"] = savedMirror;
  rmSync(configHome, { recursive: true, force: true });
  if (savedConfigHome === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = savedConfigHome;
});

beforeEach(() => {
  repo = createRepository();
});

afterEach(() => {
  repo.remove();
  // Bun's global bunfig.toml, if a test wrote one.
  rmSync(join(configHome, ".bunfig.toml"), { force: true });
});

/** An npm project: package-lock.json makes npm-check-updates read .npmrc's min-release-age. */
function npmProject(manifest: object, files: Record<string, string | object> = {}): void {
  repo.write({
    ".npmrc": `registry=${registry.url}\nmin-release-age=1\n`,
    "package-lock.json": "{}\n",
    "package.json": manifest,
    ...files,
  });
}

/** A pnpm project: pnpm-lock.yaml makes npm-check-updates read minimumReleaseAge. */
function pnpmProject(workspace: string, files: Record<string, string | object> = {}): void {
  repo.write({
    ".npmrc": `registry=${registry.url}\n`,
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "pnpm-workspace.yaml": `minimumReleaseAge: 1440\n${workspace}`,
    "package.json": { name: "root" },
    ...files,
  });
}

/** A Yarn project, with .yarnrc.yml's 1-day npmMinimalAgeGate (in minutes). */
function yarnProject(yarnrc: string, files: Record<string, string | object> = {}): void {
  repo.write({
    ".npmrc": `registry=${registry.url}\n`,
    "yarn.lock": "__metadata:\n  version: 8\n",
    ".yarnrc.yml": `npmMinimalAgeGate: 1440\n${yarnrc}`,
    "package.json": { name: "root", packageManager: "yarn@4.12.0" },
    ...files,
  });
}

/** A Bun project, with bunfig.toml's 1-day minimumReleaseAge (in seconds). */
function bunProject(manifest: object, install = ""): void {
  repo.write({
    ".npmrc": `registry=${registry.url}\n`,
    "bun.lock": "{}\n",
    "bunfig.toml": `[install]\nminimumReleaseAge = 86400\n${install}`,
    "package.json": manifest,
  });
}

/** A project without a lockfile: package.json is `manifest`, and `files` are written besides. */
function bareProject(manifest: object, files: Record<string, string> = {}): void {
  repo.write({ ".npmrc": `registry=${registry.url}\n`, ...files, "package.json": manifest });
}

const run = (base: string, root = repo.root): Promise<CheckResult> => check({ root, base });

/**
 * `run`, with a throwaway home directory: Yarn's user .yarnrc.yml is
 * ~/.yarnrc.yml, and the machine's mustn't change what the tests find.
 */
async function runAtHome(base: string, root?: string): Promise<CheckResult> {
  const saved = { HOME: process.env["HOME"], USERPROFILE: process.env["USERPROFILE"] };
  process.env["HOME"] = process.env["USERPROFILE"] = configHome;
  try {
    return await run(base, root);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** The outdated dependencies, as "file name spec → latest". */
const outdated = (result: CheckResult): string[] =>
  result.outdated.map(({ file, name, spec, latest }) => `${file} ${name} ${spec} → ${latest}`);

/** A pnpm project on pnpm `version`, whose pnpm-workspace.yaml is `workspace`. */
function pnpmOn(version: string, workspace: string, dependencies: object): void {
  repo.write({
    ".npmrc": `registry=${registry.url}\n`,
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "pnpm-workspace.yaml": workspace,
    "package.json": { packageManager: `pnpm@${version}`, dependencies },
  });
}

/** What a pnpm project on pnpm `version` flags when it adds foo 1.2.0; its newest, 1.3.0, is younger than a day. */
async function addFoo(version: string, workspace = ""): Promise<string[]> {
  pnpmOn(version, workspace, {});
  const base = repo.commit();
  pnpmOn(version, workspace, { foo: "1.2.0" });
  return outdated(await run(base));
}

/** A pnpm project whose packageManager is `field` (none if undefined), with `files` besides. */
const pnpmManaging = (field?: string, files: Record<string, string | object> = {}): void =>
  pnpmProject("", {
    "package.json": field === undefined ? {} : { packageManager: field },
    ...files,
  });

/** Runs the check on the project in web/. */
const runInWeb = (base: string): Promise<CheckResult> => run(base, join(repo.root, "web"));

/** A pnpm project in web/, beside an npm one at the top whose files mustn't be read. */
function webProject(files: Record<string, string | object>): void {
  repo.write({
    "package.json": { packageManager: "npm@1.0.0", dependencies: { foo: "1.0.0" } },
    "package-lock.json": "{}\n",
    "latest-or-bust.json": { exempt: { foo: { reason: "only at the top" } } },
    ".nvmrc": "18\n",
    "web/.npmrc": `registry=${registry.url}\n`,
    "web/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "web/pnpm-workspace.yaml":
      "minimumReleaseAge: 1440\npackages: [packages/*]\ncatalog:\n  baz: 3.0.0\n",
    "web/package.json": { packageManager: "pnpm@12.20.0", dependencies: { foo: "1.0.0" } },
    "web/packages/a/package.json": {},
    "web/.nvmrc": "24\n",
    ...files,
  });
}

describe("check", () => {
  it("passes, without asking the registry, when no dependency changed", async () => {
    npmProject({ dependencies: { foo: "1.0.0" } });
    const base = repo.commit();
    repo.write({ "package.json": { name: "renamed", dependencies: { foo: "1.0.0" } } });
    const result = await run(base);
    assert.equal(result.checked.size, 0);
    assert.deepEqual(result.outdated, []);
  });

  it("flags an added dependency that isn't the newest release", async () => {
    npmProject({ dependencies: {} });
    const base = repo.commit();
    npmProject({ dependencies: { "@scope/bar": "^1.0.0" } });
    const result = await run(base);
    assert.deepEqual(result.checked, new Map([["package.json", ["@scope/bar"]]]));
    assert.deepEqual(outdated(result), ["package.json @scope/bar ^1.0.0 → ^2.0.0"]);
  });

  it("flags an upgrade that stops short of the newest release", async () => {
    npmProject({ dependencies: { foo: "1.0.0" } });
    const base = repo.commit();
    npmProject({ dependencies: { foo: "1.1.0" } });
    assert.deepEqual(outdated(await run(base)), ["package.json foo 1.1.0 → 1.2.0"]);
  });

  it("flags a range whose floor isn't the newest release", async () => {
    npmProject({ dependencies: { foo: "^1.0.0" } });
    const base = repo.commit();
    npmProject({ dependencies: { foo: "^1.1.0" } });
    assert.deepEqual(outdated(await run(base)), ["package.json foo ^1.1.0 → ^1.2.0"]);
  });

  it("passes an upgrade to the newest release the cooldown allows", async () => {
    npmProject({ dependencies: { foo: "1.0.0" } });
    const base = repo.commit();
    npmProject({ devDependencies: { foo: "1.2.0" } });
    const result = await run(base);
    assert.deepEqual(result.checked, new Map([["package.json", ["foo"]]]));
    assert.deepEqual(result.outdated, []);
  });

  // The newest of foo, 1.3.0, and of fresh, 1.0.0, are in the cooldown.
  it("fails on a dependency it finds no release of, and passes the rest", async () => {
    npmProject({ dependencies: {} });
    const base = repo.commit();
    npmProject({
      dependencies: { foo: "1.2.0", "not-on-the-registry": "^1.0.0" },
      devDependencies: { fresh: "1.0.0" },
    });
    const result = await run(base);
    assert.deepEqual(result.outdated, []);
    assert.deepEqual(result.notFound, [
      { file: "package.json", name: "not-on-the-registry", spec: "^1.0.0" },
    ]);
  });

  it("fails on a dependency it finds no release of in a catalog, or on its major", async () => {
    pnpmProject("");
    const base = repo.commit();
    pnpmProject("catalogs:\n  next:\n    fresh: 1.0.0\n    missing: ^1.0.0\n", {
      "latest-or-bust.json": { exempt: { gone: { reason: "testing", allow: "minor" } } },
      "package.json": { name: "root", dependencies: { gone: "^2.0.0" } },
    });
    const result = await run(base);
    assert.deepEqual(result.notFound, [
      { file: "package.json", name: "gone", spec: "^2.0.0" },
      { file: "pnpm-workspace.yaml", catalog: "next", name: "missing", spec: "^1.0.0" },
    ]);
  });

  it("leaves alone outdated dependencies the change didn't touch", async () => {
    npmProject({ dependencies: { foo: "1.0.0", "@scope/bar": "1.0.0" } });
    const base = repo.commit();
    npmProject({ dependencies: { foo: "1.0.0", "@scope/bar": "2.0.0" } });
    const result = await run(base);
    assert.deepEqual(result.checked, new Map([["package.json", ["@scope/bar"]]]));
    assert.deepEqual(result.outdated, []);
  });

  it("skips what latest-or-bust.json exempts, in every package and catalog", async () => {
    pnpmProject("packages:\n  - 'packages/*'\n");
    const base = repo.commit();
    pnpmProject("packages:\n  - 'packages/*'\ncatalog:\n  foo: 1.0.0\n", {
      "latest-or-bust.json": { exempt: { foo: { reason: "foo 1.2 breaks us" } } },
      "package.json": { name: "root", dependencies: { foo: "1.0.0" } },
      "packages/a/package.json": { dependencies: { foo: "1.1.0", baz: "3.0.0" } },
    });
    const result = await run(base);
    assert.deepEqual(
      result.checked,
      new Map([
        ["package.json", ["foo"]],
        ["packages/a/package.json", ["baz", "foo"]],
        ["pnpm-workspace.yaml", ["foo"]],
      ]),
    );
    const reason = "foo 1.2 breaks us";
    assert.deepEqual(result.exempted, [
      { file: "package.json", name: "foo", reason },
      { file: "packages/a/package.json", name: "foo", reason },
      { file: "pnpm-workspace.yaml", name: "foo", reason },
    ]);
    assert.deepEqual(result.outdated, []);
  });

  it('wants the newest release on the major for "allow": "minor"', async () => {
    const config = {
      exempt: {
        "@scope/bar": { reason: "bar 2 drops Node.js 22", allow: "minor" },
        foo: { reason: "foo 2 isn't out, so this changes nothing", allow: "minor" },
      },
    };
    npmProject({ dependencies: {} });
    const base = repo.commit();
    npmProject(
      { dependencies: { "@scope/bar": "^1.0.0", foo: "1.1.0" } },
      { "latest-or-bust.json": config },
    );
    const result = await run(base);
    // @scope/bar's 2.0.0 is out, but 1.0.0 is the newest 1.x; foo's 1.2.0 is the newest 1.x.
    assert.deepEqual(outdated(result), ["package.json foo 1.1.0 → 1.2.0"]);
    assert.equal(result.outdated[0]?.allow, "minor");
    assert.deepEqual(
      result.exempted.map(({ name, allow }) => `${name} ${String(allow)}`),
      ["@scope/bar minor", "foo minor"],
    );
  });

  it("fails on an invalid latest-or-bust.json", async () => {
    npmProject({});
    const base = repo.commit();
    repo.write({ "latest-or-bust.json": { exempt: { foo: {} } } });
    await assert.rejects(run(base), /exempt\.foo needs a reason/);
  });

  it("applies pnpm's cooldown without pnpm-lock.yaml", async () => {
    repo.write({ ".npmrc": `registry=${registry.url}\n`, "package.json": { dependencies: {} } });
    const base = repo.commit();
    repo.write({
      "package.json": { dependencies: { foo: "1.2.0" } },
      "pnpm-workspace.yaml": "minimumReleaseAge: 1440\n",
    });
    // Not "1.2.0 → 1.3.0": 1.3.0 is younger than a day.
    assert.deepEqual(outdated(await run(base)), []);
  });

  it("compares a name in more than one section in each", async () => {
    npmProject({ dependencies: { foo: "1.0.0" }, devDependencies: { foo: "1.0.0" } });
    const base = repo.commit();
    npmProject({ dependencies: { foo: "1.1.0" }, devDependencies: { foo: "1.0.0", baz: "3.0.0" } });
    const result = await run(base);
    assert.deepEqual(result.checked, new Map([["package.json", ["baz", "foo"]]]));
    assert.deepEqual(result.outdated, [
      {
        file: "package.json",
        section: "dependencies",
        name: "foo",
        spec: "1.1.0",
        latest: "1.2.0",
      },
    ]);
  });

  it("leaves alone a dependency moved to another section with the same spec", async () => {
    npmProject({ dependencies: { foo: "1.0.0", baz: "3.0.0" } });
    const base = repo.commit();
    npmProject({ dependencies: { baz: "3.0.0" }, devDependencies: { foo: "1.0.0" } });
    const result = await run(base);
    assert.equal(result.checked.size, 0);
    assert.deepEqual(result.outdated, []);
  });

  it("checks a change to another section's spec, not taking it for a move", async () => {
    npmProject({ dependencies: { foo: "^1.2.0" }, optionalDependencies: { foo: "^1.0.0" } });
    const base = repo.commit();
    npmProject({ dependencies: { foo: "^1.0.0" }, optionalDependencies: { foo: "^1.0.0" } });
    assert.deepEqual(
      (await run(base)).outdated.map(
        ({ section, spec, latest }) => `${String(section)} ${spec} → ${latest}`,
      ),
      ["dependencies ^1.0.0 → ^1.2.0"],
    );
  });

  it("checks a name added to a second section, by the spec there", async () => {
    npmProject({ dependencies: { foo: "1.2.0" } });
    const base = repo.commit();
    npmProject({ dependencies: { foo: "1.2.0" }, optionalDependencies: { foo: "1.0.0" } });
    assert.deepEqual(
      (await run(base)).outdated.map(
        ({ section, spec, latest }) => `${String(section)} ${spec} → ${latest}`,
      ),
      ["optionalDependencies 1.0.0 → 1.2.0"],
    );
  });

  describe("pnpm's default minimumReleaseAge", () => {
    it("applies on pnpm 11 and later when nothing sets one", async () => {
      assert.deepEqual(await addFoo("11.0.0"), []);
      assert.deepEqual(await addFoo("12.21.0+sha512.abc"), []);
    });

    // The fake pnpm is a shell script.
    const skip = process.platform === "win32";
    it("takes pnpm's version from pnpm --version without packageManager", { skip }, async () => {
      const bin = mkdtempSync(join(tmpdir(), "latest-or-bust-bin-"));
      const path = process.env["PATH"];
      process.env["PATH"] = `${bin}${delimiter}${path ?? ""}`;
      try {
        for (const [version, flagged] of [
          ["11.0.0", []],
          ["10.5.0", ["package.json foo 1.2.0 → 1.3.0"]],
        ] as const) {
          writeFileSync(join(bin, "pnpm"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
          repo.write({
            ".npmrc": `registry=${registry.url}\n`,
            "pnpm-workspace.yaml": "",
            "package.json": {},
          });
          const base = repo.commit();
          repo.write({ "package.json": { dependencies: { foo: "1.2.0" } } });
          assert.deepEqual(outdated(await run(base)), flagged, `pnpm ${version}`);
        }
      } finally {
        if (path === undefined) delete process.env["PATH"];
        else process.env["PATH"] = path;
        rmSync(bin, { recursive: true, force: true });
      }
    });

    it("applies to a project that names pnpm only in packageManager", async () => {
      bareProject({ packageManager: "pnpm@11.0.0", dependencies: {} });
      const base = repo.commit();
      bareProject({ packageManager: "pnpm@11.0.0", dependencies: { foo: "1.2.0" } });
      assert.deepEqual(outdated(await run(base)), []);
    });

    it("doesn't apply before pnpm 11", async () => {
      assert.deepEqual(await addFoo("10.28.0"), ["package.json foo 1.2.0 → 1.3.0"]);
    });

    it("gives way to one pnpm-workspace.yaml sets", async () => {
      const flagged = ["package.json foo 1.2.0 → 1.3.0"];
      assert.deepEqual(await addFoo("11.0.0", "minimumReleaseAge: 0\n"), flagged);
      assert.deepEqual(await addFoo("11.0.0", "minimum-release-age: 60\n"), flagged);
    });

    it("takes PNPM_CONFIG_MINIMUM_RELEASE_AGE over the default and the global config", async () => {
      const global = join(configHome, "pnpm", "config.yaml");
      mkdirSync(join(configHome, "pnpm"), { recursive: true });
      writeFileSync(global, "minimumReleaseAge: 1440\n");
      process.env["PNPM_CONFIG_MINIMUM_RELEASE_AGE"] = "0";
      try {
        assert.deepEqual(await addFoo("11.0.0"), ["package.json foo 1.2.0 → 1.3.0"]);
      } finally {
        delete process.env["PNPM_CONFIG_MINIMUM_RELEASE_AGE"];
        rmSync(join(configHome, "pnpm"), { recursive: true, force: true });
      }
    });

    it("leaves out what minimumReleaseAgeExclude names", async () => {
      assert.deepEqual(await addFoo("11.0.0", "minimumReleaseAgeExclude:\n  - foo\n"), [
        "package.json foo 1.2.0 → 1.3.0",
      ]);
    });

    it("gives way to one pnpm's global config sets, and leaves that file alone", async () => {
      const global = join(configHome, "pnpm", "config.yaml");
      mkdirSync(join(configHome, "pnpm"), { recursive: true });
      writeFileSync(global, "minimumReleaseAge: 0\n");
      try {
        assert.deepEqual(await addFoo("11.0.0"), ["package.json foo 1.2.0 → 1.3.0"]);
        assert.equal(readFileSync(global, "utf8"), "minimumReleaseAge: 0\n");
      } finally {
        rmSync(join(configHome, "pnpm"), { recursive: true, force: true });
      }
    });

    it("keeps the global config's other settings, such as the registry", async () => {
      mkdirSync(join(configHome, "pnpm"), { recursive: true });
      writeFileSync(join(configHome, "pnpm", "config.yaml"), `registry: ${registry.url}\n`);
      try {
        repo.write({
          "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
          "package.json": { packageManager: "pnpm@11.0.0" },
        });
        const base = repo.commit();
        // No .npmrc: the registry comes from the global config. Only the fake
        // registry has a foo 1.2.0, and the cooldown keeps 1.3.0 out.
        repo.write({
          "package.json": { packageManager: "pnpm@11.0.0", dependencies: { foo: "1.1.0" } },
        });
        const result = await run(base);
        assert.deepEqual(result.notFound, []);
        assert.deepEqual(outdated(result), ["package.json foo 1.1.0 → 1.2.0"]);
      } finally {
        rmSync(join(configHome, "pnpm"), { recursive: true, force: true });
      }
    });
  });

  it("checks npm workspace packages, new ones too, and nothing outside them", async () => {
    npmProject(
      { workspaces: ["packages/**"] },
      { "packages/a/package.json": { dependencies: { foo: "1.0.0" } } },
    );
    const base = repo.commit();
    npmProject(
      { workspaces: ["packages/**"] },
      {
        "packages/a/package.json": { dependencies: { foo: "1.1.0" } },
        "packages/new/package.json": { devDependencies: { "@scope/bar": "1.0.0" } },
        // Matches the pattern and isn't ignored, but is never a workspace package.
        "packages/a/node_modules/x/package.json": { dependencies: { foo: "1.0.0" } },
        "test/fixture/package.json": { dependencies: { foo: "1.0.0" } },
      },
    );
    assert.deepEqual(outdated(await run(base)), [
      "packages/a/package.json foo 1.1.0 → 1.2.0",
      "packages/new/package.json @scope/bar 1.0.0 → 2.0.0",
    ]);
  });

  it("checks pnpm workspace packages, with pnpm's minimumReleaseAge", async () => {
    const workspace = "packages:\n  - 'packages/*'\n";
    pnpmProject(workspace, { "packages/a/package.json": { dependencies: { foo: "1.0.0" } } });
    const base = repo.commit();
    pnpmProject(workspace, {
      "packages/a/package.json": { dependencies: { foo: "1.1.0", baz: "workspace:*" } },
    });
    assert.deepEqual(outdated(await run(base)), ["packages/a/package.json foo 1.1.0 → 1.2.0"]);
  });

  it("checks changed pnpm catalog entries, not packages' own pins of them", async () => {
    pnpmProject("packages:\n  - web\ncatalog:\n  foo: 1.0.0\n", {
      "web/package.json": { dependencies: { foo: "1.0.0", baz: "catalog:" } },
    });
    const base = repo.commit();
    pnpmProject("packages:\n  - web\ncatalog:\n  foo: 1.1.0\n  baz: 3.0.0\n");
    const result = await run(base);
    assert.deepEqual(result.checked, new Map([["pnpm-workspace.yaml", ["baz", "foo"]]]));
    assert.deepEqual(outdated(result), ["pnpm-workspace.yaml foo 1.1.0 → 1.2.0"]);
  });

  it("checks named pnpm catalogs too", async () => {
    pnpmProject("packages: [web]\ncatalogs:\n  legacy:\n    '@scope/bar': 1.0.0\n");
    const base = repo.commit();
    pnpmProject(
      "packages: [web]\ncatalogs:\n  legacy:\n    '@scope/bar': ^1.0.0\n  next:\n    foo: 1.2.0\n",
    );
    const result = await run(base);
    assert.deepEqual(result.checked, new Map([["pnpm-workspace.yaml", ["@scope/bar", "foo"]]]));
    assert.deepEqual(outdated(result), ["pnpm-workspace.yaml @scope/bar ^1.0.0 → ^2.0.0"]);
    assert.equal(result.outdated[0]?.catalog, "legacy");
  });

  it("checks a named catalog with a colon in its name", async () => {
    pnpmProject("catalogs:\n  'react:17':\n    foo: 1.0.0\n");
    const base = repo.commit();
    pnpmProject("catalogs:\n  'react:17':\n    foo: 1.1.0\n");
    const result = await run(base);
    assert.deepEqual(result.checked, new Map([["pnpm-workspace.yaml", ["foo"]]]));
    assert.deepEqual(outdated(result), ["pnpm-workspace.yaml foo 1.1.0 → 1.2.0"]);
    assert.equal(result.outdated[0]?.catalog, "react:17");
  });

  it("judges each catalog's entry by its own spec", async () => {
    pnpmProject("catalog:\n  foo: 1.0.0\ncatalogs:\n  legacy:\n    foo: ^1.0.0\n");
    const base = repo.commit();
    // legacy holds foo back, untouched; next's foo is current; the default's isn't.
    pnpmProject(
      "catalog:\n  foo: 1.1.0\ncatalogs:\n  legacy:\n    foo: ^1.0.0\n  next:\n    foo: 1.2.0\n",
    );
    const result = await run(base);
    assert.deepEqual(result.checked, new Map([["pnpm-workspace.yaml", ["foo"]]]));
    assert.deepEqual(outdated(result), ["pnpm-workspace.yaml foo 1.1.0 → 1.2.0"]);
  });

  it("checks catalogs without a packages list or pnpm-lock.yaml, with the cooldown", async () => {
    repo.write({
      ".npmrc": `registry=${registry.url}\n`,
      "pnpm-workspace.yaml": "minimumReleaseAge: 1440\ncatalog:\n  foo: 1.0.0\n",
      "package.json": { name: "root" },
    });
    const base = repo.commit();
    repo.write({ "pnpm-workspace.yaml": "minimumReleaseAge: 1440\ncatalog:\n  foo: 1.1.0\n" });
    assert.deepEqual(outdated(await run(base)), ["pnpm-workspace.yaml foo 1.1.0 → 1.2.0"]);
  });

  it("checks Yarn's catalogs in .yarnrc.yml, with its npmMinimalAgeGate", async () => {
    yarnProject("catalog:\n  foo: 1.0.0\n");
    const base = repo.commit();
    yarnProject("catalog:\n  foo: 1.1.0\ncatalogs:\n  legacy:\n    '@scope/bar': ^1.0.0\n", {
      "package.json": { name: "root", dependencies: { foo: "1.2.0" } },
    });
    const result = await runAtHome(base);
    assert.deepEqual(
      result.checked,
      new Map([
        ["package.json", ["foo"]],
        [".yarnrc.yml", ["@scope/bar", "foo"]],
      ]),
    );
    // package.json's foo is the newest release the age gate allows.
    assert.deepEqual(outdated(result), [
      ".yarnrc.yml foo 1.1.0 → 1.2.0",
      ".yarnrc.yml @scope/bar ^1.0.0 → ^2.0.0",
    ]);
    assert.equal(result.outdated[1]?.catalog, "legacy");
  });

  it("honors .yarnrc.yml's npmMinimalAgeGate and npmPreapprovedPackages without yarn.lock", async () => {
    const yarnrc = { ".yarnrc.yml": "npmMinimalAgeGate: 1d\nnpmPreapprovedPackages: ['h*']\n" };
    bareProject({ packageManager: "yarn@4.12.0", dependencies: {} }, yarnrc);
    const base = repo.commit();
    bareProject(
      { packageManager: "yarn@4.12.0", dependencies: { foo: "1.2.0", hot: "1.0.0" } },
      yarnrc,
    );
    // Not foo's 1.3.0, younger than the gate; hot's 1.1.0 is preapproved.
    assert.deepEqual(outdated(await runAtHome(base)), ["package.json hot 1.0.0 → 1.1.0"]);
  });

  it("takes a bunfig.toml without [install] for Bun's runtime, not its package manager", async () => {
    const files = {
      ".npmrc": `registry=${registry.url}\nmin-release-age=1\n`,
      "bunfig.toml": "[test]\npreload = ['./setup.ts']\n",
    };
    bareProject({ dependencies: {} }, files);
    const base = repo.commit();
    bareProject({ dependencies: { foo: "1.2.0" } }, files);
    // An npm project, so .npmrc's min-release-age applies: 1.3.0 is younger.
    assert.deepEqual(outdated(await run(base)), []);
  });

  it("honors Bun's minimumReleaseAge and its exclusions, from bunfig.toml", async () => {
    bunProject({ dependencies: {} });
    const base = repo.commit();
    bunProject(
      { dependencies: { foo: "1.2.0", hot: "1.0.0" } },
      'minimumReleaseAgeExcludes = ["hot"]\n',
    );
    const result = await run(base);
    assert.deepEqual(result.checked, new Map([["package.json", ["foo", "hot"]]]));
    assert.deepEqual(outdated(result), ["package.json hot 1.0.0 → 1.1.0"]);
  });

  it("takes Bun's minimumReleaseAge from the global bunfig.toml, never from .npmrc", async () => {
    bunProject({ dependencies: {} });
    const base = repo.commit();
    // Bun doesn't read .npmrc's min-release-age: without a cooldown, 1.3.0 is the newest.
    repo.write({
      ".npmrc": `registry=${registry.url}\nmin-release-age=1\n`,
      "bunfig.toml": "[install]\n",
      "package.json": { dependencies: { foo: "1.2.0" } },
    });
    assert.deepEqual(outdated(await run(base)), ["package.json foo 1.2.0 → 1.3.0"]);
    writeFileSync(join(configHome, ".bunfig.toml"), "[install]\nminimumReleaseAge = 86400\n");
    assert.deepEqual(outdated(await run(base)), []);
    // A cooldown small enough that String() writes it with an exponent.
    repo.write({ "bunfig.toml": "[install]\nminimumReleaseAge = 0.000001\n" });
    assert.deepEqual(outdated(await run(base)), ["package.json foo 1.2.0 → 1.3.0"]);
  });

  it("checks Bun's catalogs in the root package.json", async () => {
    bunProject({ workspaces: { packages: ["web"], catalog: { foo: "1.0.0" } } });
    const base = repo.commit();
    bunProject({
      workspaces: { packages: ["web"], catalog: { foo: "1.1.0" } },
      catalogs: { legacy: { "@scope/bar": "^2.0.0" } },
    });
    const result = await run(base);
    assert.deepEqual(result.checked, new Map([["package.json catalogs", ["@scope/bar", "foo"]]]));
    assert.deepEqual(result.outdated, [
      { file: "package.json", catalog: "default", name: "foo", spec: "1.1.0", latest: "1.2.0" },
    ]);
  });

  it("fails on a bunfig.toml it can't read, naming it", async () => {
    bunProject({ dependencies: {} });
    const base = repo.commit();
    repo.write({ "bunfig.toml": "[install]\nminimumReleaseAge = '1d'\n" });
    await assert.rejects(run(base), /Can't parse bunfig\.toml/);
  });

  it("ignores .ncurc, whatever it says", async () => {
    npmProject({ workspaces: ["packages/*"] });
    const base = repo.commit();
    const manifest = {
      workspaces: ["packages/*"],
      devDependencies: { foo: "1.0.0", "@scope/bar": "1.0.0" },
    };
    npmProject(manifest, {
      ".ncurc.json": {
        reject: ["@scope/bar"],
        upgrade: true,
        workspaces: true,
        dep: "prod",
        errorLevel: 2,
        jsonAll: true,
      },
      "packages/a/package.json": { name: "a" },
    });
    assert.deepEqual(outdated(await run(base)), [
      "package.json @scope/bar 1.0.0 → 2.0.0",
      "package.json foo 1.0.0 → 1.2.0",
    ]);
    assert.deepEqual(JSON.parse(readFileSync(join(repo.root, "package.json"), "utf8")), manifest);
  });

  describe("in a subfolder of the repository", () => {
    it("compares the project's own files, not those at the top, with the base", async () => {
      webProject({});
      const base = repo.commit();
      assert.equal((await runInWeb(base)).checked.size, 0);
      webProject({
        "package.json": { dependencies: { baz: "1.0.0" } },
        ".nvmrc": "20\n",
        "apps/package.json": { dependencies: { baz: "1.0.0" } },
      });
      assert.equal((await runInWeb(base)).checked.size, 0);
    });

    it("checks the project's package.json, workspace, catalogs, package manager and Node.js", async () => {
      webProject({});
      const base = repo.commit();
      webProject({
        "web/pnpm-workspace.yaml":
          'minimumReleaseAge: 1440\npackages: [packages/*]\ncatalog:\n  baz: 3.0.0\n  "@scope/bar": 1.0.0\n',
        "web/package.json": { packageManager: "pnpm@12.19.0", dependencies: { foo: "1.1.0" } },
        "web/packages/a/package.json": { dependencies: { foo: "1.0.0" } },
        "web/.nvmrc": "22\n",
      });
      const result = await runInWeb(base);
      // foo 1.3.0 and pnpm 12.21.0 are in the cooldown web/pnpm-workspace.yaml sets.
      assert.deepEqual(outdated(result), [
        "package.json foo 1.1.0 → 1.2.0",
        "packages/a/package.json foo 1.0.0 → 1.2.0",
        "pnpm-workspace.yaml @scope/bar 1.0.0 → 2.0.0",
        "package.json pnpm pnpm@12.19.0 → pnpm@12.20.0",
        ".nvmrc node 22 → 26",
      ]);
      assert.deepEqual(result.exempted, []);
    });

    it("takes its exemptions from the project's latest-or-bust.json", async () => {
      webProject({ "web/latest-or-bust.json": { exempt: { foo: { reason: "in web" } } } });
      const base = repo.commit();
      repo.write({ "web/package.json": { dependencies: { foo: "1.1.0" } } });
      const result = await runInWeb(base);
      assert.deepEqual(result.exempted, [{ file: "package.json", name: "foo", reason: "in web" }]);
      assert.deepEqual(result.outdated, []);
    });

    it("honors the nearest .yarnrc.yml's npmMinimalAgeGate, up to the top, as Yarn does", async () => {
      const packageManager = "yarn@4.12.0";
      const web = join(repo.root, "web");
      repo.write({
        ".yarnrc.yml": "npmMinimalAgeGate: 1d\n",
        "web/.npmrc": `registry=${registry.url}\n`,
        "web/.yarnrc.yml": "npmPreapprovedPackages: [hot]\n",
        "web/yarn.lock": "",
        "web/package.json": { packageManager },
      });
      const base = repo.commit();
      const dependencies = { foo: "1.1.0", hot: "1.0.0" };
      repo.write({ "web/package.json": { packageManager, dependencies } });
      // hot is preapproved in web/, though the gate is set above it.
      assert.deepEqual(outdated(await runAtHome(base, web)), [
        "package.json foo 1.1.0 → 1.2.0",
        "package.json hot 1.0.0 → 1.1.0",
      ]);
      // One nearer that turns it off wins.
      repo.write({ "web/.yarnrc.yml": "npmMinimalAgeGate: 0\n" });
      assert.deepEqual(outdated(await runAtHome(base, web)), [
        "package.json foo 1.1.0 → 1.3.0",
        "package.json hot 1.0.0 → 1.1.0",
      ]);
    });

    it("checks Yarn's catalogs above the project, but not another project's", async () => {
      const yarnrc = "npmMinimalAgeGate: 1d\ncatalog:\n  foo: ";
      repo.write({
        ".yarnrc.yml": `${yarnrc}1.0.0\n`,
        "apps/web/.npmrc": `registry=${registry.url}\n`,
        "apps/web/yarn.lock": "",
        "apps/web/package.json": { packageManager: "yarn@4.12.0" },
      });
      const base = repo.commit();
      repo.write({ ".yarnrc.yml": `${yarnrc}1.1.0\n` });
      const web = join(repo.root, "apps/web");
      assert.deepEqual(outdated(await runAtHome(base, web)), [
        "../../.yarnrc.yml foo 1.1.0 → 1.2.0",
      ]);
      repo.write({ "package.json": {} });
      assert.equal((await runAtHome(base, web)).checked.size, 0);
    });

    it("compares linked manifests and catalogs by what the files they link to say", async () => {
      const files = {
        "shared.json": { dependencies: { foo: "1.0.0" } },
        "shared.yaml": "minimumReleaseAge: 1440\ncatalog:\n  foo: 1.0.0\n",
        "web/.npmrc": `registry=${registry.url}\n`,
      };
      repo.write(files);
      symlinkSync("../shared.json", join(repo.root, "web/package.json"));
      symlinkSync("../shared.yaml", join(repo.root, "web/pnpm-workspace.yaml"));
      const base = repo.commit();
      assert.equal((await runInWeb(base)).checked.size, 0);
      repo.write({ "shared.json": { dependencies: { foo: "1.1.0" } } });
      assert.deepEqual(outdated(await runInWeb(base)), ["package.json foo 1.1.0 → 1.2.0"]);
    });

    it("checks workspace packages outside the project's folder", async () => {
      const workspace = {
        "web/pnpm-workspace.yaml": "minimumReleaseAge: 1440\npackages: [packages/*, ../shared]\n",
      };
      webProject({ ...workspace, "shared/package.json": {}, "other/package.json": {} });
      const base = repo.commit();
      const manifest = { dependencies: { foo: "1.1.0" } };
      repo.write({
        "shared/package.json": manifest,
        "other/package.json": manifest,
        "web/packages/a/package.json": manifest,
      });
      assert.deepEqual(outdated(await runInWeb(base)), [
        "../shared/package.json foo 1.1.0 → 1.2.0",
        "packages/a/package.json foo 1.1.0 → 1.2.0",
      ]);
    });

    it("follows a version file linked to the one at the top", async () => {
      webProject({});
      rmSync(join(repo.root, "web/.nvmrc"));
      symlinkSync("../.nvmrc", join(repo.root, "web/.nvmrc"));
      symlinkSync("../../outside", join(repo.root, "web/outside"));
      const base = repo.commit();
      assert.equal((await runInWeb(base)).checked.size, 0);
      const web = join(repo.root, "web");
      assert.equal(resolvedAtRevision(web, base, ".nvmrc"), "18\n");
      assert.equal(resolvedAtRevision(web, base, "outside"), undefined);
      repo.write({ ".nvmrc": "22\n" });
      assert.deepEqual(outdated(await runInWeb(base)), [".nvmrc node 22 → 26"]);
    });
  });

  it("fails when the root has no package.json or pnpm-workspace.yaml", async () => {
    repo.write({ "web/package.json": { dependencies: {} } });
    const base = repo.commit();
    repo.write({ "web/package.json": { dependencies: { foo: "1.0.0" } } });
    await assert.rejects(
      run(base),
      /no package\.json or pnpm-workspace\.yaml in .*: run latest-or-bust in the folder/,
    );
  });

  it("fails on an unparseable manifest, naming it", async () => {
    npmProject({});
    const base = repo.commit();
    repo.write({ "package.json": "{" });
    await assert.rejects(run(base), /Can't parse .*package\.json/);
  });

  describe("the package manager", () => {
    it("checks packageManager when the change sets or changes it, with the cooldown", async () => {
      pnpmManaging();
      const base = repo.commit();
      pnpmManaging("pnpm@12.19.0");
      const result = await run(base);
      assert.deepEqual(result.checked, new Map([["package.json packageManager", ["pnpm"]]]));
      assert.deepEqual(outdated(result), ["package.json pnpm pnpm@12.19.0 → pnpm@12.20.0"]);
      assert.equal(result.outdated[0]?.field, "packageManager");
      assert.deepEqual(result.exempted, []);
      assert.deepEqual(result.notFound, []);
      // 12.21.0 is younger than the cooldown, and the hash doesn't matter.
      pnpmManaging("pnpm@12.20.0+sha512.abc");
      assert.deepEqual(outdated(await run(base)), []);
    });

    it("leaves packageManager alone when the change doesn't change it, or takes it out", async () => {
      pnpmManaging("pnpm@12.19.0");
      const base = repo.commit();
      repo.write({ "package.json": { packageManager: "pnpm@12.19.0", dependencies: {} } });
      assert.equal((await run(base)).checked.size, 0);
      // Corepack's hash, added or changed, isn't the version.
      pnpmManaging("pnpm@12.19.0+sha512.abc");
      assert.equal((await run(base)).checked.size, 0);
      pnpmManaging();
      assert.equal((await run(base)).checked.size, 0);
      // Nor one without a version.
      pnpmManaging("pnpm");
      assert.equal((await run(base)).checked.size, 0);
    });

    it("checks a switch to another package manager at the same version", async () => {
      pnpmManaging("yarn@12.19.0");
      const base = repo.commit();
      pnpmManaging("pnpm@12.19.0");
      assert.deepEqual(outdated(await run(base)), [
        "package.json pnpm pnpm@12.19.0 → pnpm@12.20.0",
      ]);
    });

    it("asks Yarn 1 for the newest Yarn, or with allow minor, the newest Yarn 1", async () => {
      yarnProject("", { "package.json": { name: "root" } });
      const base = repo.commit();
      repo.write({ "package.json": { name: "root", packageManager: "yarn@1.22.21" } });
      assert.deepEqual(outdated(await run(base)), ["package.json yarn yarn@1.22.21 → yarn@4.12.0"]);
      repo.write({
        "latest-or-bust.json": { exempt: { yarn: { reason: "Yarn 1", allow: "minor" } } },
      });
      const result = await run(base);
      assert.deepEqual(outdated(result), ["package.json yarn yarn@1.22.21 → yarn@1.22.22"]);
      assert.equal(result.outdated[0]?.allow, "minor");
      assert.deepEqual(
        result.exempted.map(({ name, field }) => `${name} ${String(field)}`),
        ["yarn packageManager"],
      );
    });

    it("skips a package manager latest-or-bust.json exempts", async () => {
      pnpmManaging();
      const base = repo.commit();
      pnpmManaging("pnpm@12.19.0", {
        "latest-or-bust.json": { exempt: { pnpm: { reason: "Held back" } } },
      });
      const result = await run(base);
      assert.deepEqual(result.checked, new Map([["package.json packageManager", ["pnpm"]]]));
      assert.deepEqual(result.outdated, []);
      assert.equal(result.exempted.length, 1);
    });

    it("fails on a package manager it finds no release of", async () => {
      bunProject({ name: "root" });
      const base = repo.commit();
      repo.write({ "package.json": { name: "root", packageManager: "bun@1.3.0" } });
      const result = await run(base);
      assert.deepEqual(
        result.notFound.map(
          ({ file, field, name, spec }) => `${file} ${String(field)} ${name} ${spec}`,
        ),
        ["package.json packageManager bun bun@1.3.0"],
      );
    });
  });

  describe("Node.js", () => {
    it("checks .node-version and .nvmrc when the change sets or changes them", async () => {
      npmProject({});
      const base = repo.commit();
      repo.write({ ".node-version": "24\n", ".nvmrc": "lts/*\n" });
      const result = await run(base);
      assert.deepEqual(
        result.checked,
        new Map([
          [".node-version", ["node"]],
          [".nvmrc", ["node"]],
        ]),
      );
      assert.deepEqual(outdated(result), [".node-version node 24 → 26"]);
      assert.deepEqual(result.exempted, []);
      assert.deepEqual(result.notFound, []);
      repo.write({ ".node-version": "v26.1.0\n" });
      assert.deepEqual(outdated(await run(base)), [".node-version node v26.1.0 → v26.2.0"]);
      repo.write({ ".node-version": "27\n" });
      assert.deepEqual(outdated(await run(base)), []);
    });

    it("leaves alone a version file the change doesn't change, or takes out", async () => {
      npmProject({}, { ".node-version": "22\n" });
      const base = repo.commit();
      repo.write({ ".node-version": "# Node.js\n22 # for now\n" });
      assert.equal((await run(base)).checked.size, 0);
      rmSync(join(repo.root, ".node-version"));
      assert.equal((await run(base)).checked.size, 0);
    });

    it('wants the newest on its line with "allow": "minor", and skips it without', async () => {
      npmProject({});
      const base = repo.commit();
      repo.write({
        ".node-version": "24.11.1\n",
        "latest-or-bust.json": { exempt: { node: { reason: "Node 24", allow: "minor" } } },
      });
      const result = await run(base);
      assert.deepEqual(outdated(result), [".node-version node 24.11.1 → 24.12.0"]);
      assert.equal(result.outdated[0]?.allow, "minor");
      repo.write({ "latest-or-bust.json": { exempt: { node: { reason: "Node 24" } } } });
      const skipped = await run(base);
      assert.deepEqual(skipped.outdated, []);
      assert.deepEqual(
        skipped.exempted.map(({ file, name }) => `${file} ${name}`),
        [".node-version node"],
      );
    });

    it("fails on a version Node.js hasn't released, or one it doesn't understand", async () => {
      npmProject({});
      const base = repo.commit();
      repo.write({ ".nvmrc": "30\n" });
      assert.deepEqual(
        (await run(base)).notFound.map(({ file, name, spec }) => `${file} ${name} ${spec}`),
        [".nvmrc node 30"],
      );
      repo.write({ ".nvmrc": ">=26\n" });
      await assert.rejects(run(base), /^Error: Can't parse \.nvmrc$/);
    });

    it("fails when it can't read Node.js's releases, but for an alias of the newest", async () => {
      npmProject({});
      const base = repo.commit();
      repo.write({ ".node-version": "26\n" });
      process.env["NODEJS_ORG_MIRROR"] = `${nodeDist.url}missing`;
      try {
        await assert.rejects(run(base), /Can't read Node\.js's releases/);
        repo.write({ ".node-version": "lts/*\n" });
        const result = await run(base);
        assert.deepEqual(result.checked, new Map([[".node-version", ["node"]]]));
        assert.deepEqual([result.outdated, result.notFound], [[], []]);
      } finally {
        process.env["NODEJS_ORG_MIRROR"] = nodeDist.url;
      }
    });

    it("doesn't read a version file latest-or-bust.json exempts without allow", async () => {
      npmProject({});
      const base = repo.commit();
      repo.write({
        ".nvmrc": "system\n",
        "latest-or-bust.json": { exempt: { node: { reason: "The system's Node.js" } } },
      });
      const result = await run(base);
      assert.deepEqual(result.checked, new Map([[".nvmrc", ["node"]]]));
      assert.deepEqual([result.outdated, result.notFound], [[], []]);
      assert.deepEqual(
        result.exempted.map(({ file, name }) => `${file} ${name}`),
        [".nvmrc node"],
      );
    });

    it("compares a version file linked to another by what that one says", async () => {
      npmProject({}, { ".node-version": "24\n" });
      symlinkSync(".node-version", join(repo.root, ".nvmrc"));
      // Linked out of the tree, it's no file at the base.
      symlinkSync("../elsewhere", join(repo.root, "outside"));
      const base = repo.commit();
      repo.write({ "package.json": { dependencies: {} } });
      assert.equal((await run(base)).checked.size, 0);
      // Changed through the link, both name the new version.
      repo.write({ ".node-version": "v26.1.0\n" });
      assert.deepEqual(outdated(await run(base)), [
        ".node-version node v26.1.0 → v26.2.0",
        ".nvmrc node v26.1.0 → v26.2.0",
      ]);
      // A file that held what the link did is the same, whichever it is.
      repo.write({ ".node-version": "24\n" });
      rmSync(join(repo.root, ".nvmrc"));
      repo.write({ ".nvmrc": "24\n" });
      assert.equal((await run(base)).checked.size, 0);
      repo.write({ ".nvmrc": ".node-version\n" });
      assert.equal((await run(base)).checked.size, 0);
      assert.equal(resolvedAtRevision(repo.root, base, "outside"), undefined);
      assert.equal(resolvedAtRevision(repo.root, base, ".nvmrc"), "24\n");
    });
  });
});
