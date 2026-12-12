import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  fetchNodeReleases,
  judgeNode,
  nodeReleases,
  nodeVersionSpec,
  parseNodeSpec,
  type NodeVerdict,
} from "../src/node.ts";
import { startNodeDist, type Registry } from "./fixtures.ts";

// As index.json lists them, but in no particular order: two LTS lines, a
// Current line, and a prerelease of the next.
const INDEX = [
  { version: "v24.12.0", lts: "Krypton" },
  { version: "v26.2.0", lts: "Lithium" },
  { version: "v27.0.0-alpha.1", lts: false },
  { version: "v26.1.0", lts: "Lithium" },
  { version: "v24.11.1", lts: "Krypton" },
  { version: "v27.1.0", lts: false },
  { version: "v26.0.0", lts: false },
  { version: "v27.0.0", lts: false },
  { version: "v24.0.0", lts: false },
];
const RELEASES = nodeReleases(INDEX);

const judge = (spec: string, allow?: "minor"): NodeVerdict =>
  judgeNode(parseNodeSpec(spec), RELEASES, allow);

describe("nodeVersionSpec", () => {
  it("takes the first line that isn't blank or a comment, without a trailing comment", () => {
    assert.equal(nodeVersionSpec("26\n"), "26");
    assert.equal(nodeVersionSpec("\n# Node.js\n  v26.1.0  # for now\r\n24\n"), "v26.1.0");
  });

  it("is undefined without a file, or a version in it", () => {
    assert.equal(nodeVersionSpec(undefined), undefined);
    assert.equal(nodeVersionSpec(""), undefined);
    assert.equal(nodeVersionSpec("# none\n\n"), undefined);
  });
});

describe("parseNodeSpec", () => {
  it("reads versions and lines, with or without v and wildcards", () => {
    assert.deepEqual(parseNodeSpec("26"), {
      kind: "version",
      prefix: "",
      numbers: [26],
      wildcards: "",
    });
    assert.deepEqual(parseNodeSpec("v26.1.x"), {
      kind: "version",
      prefix: "v",
      numbers: [26, 1],
      wildcards: ".x",
    });
    assert.deepEqual(parseNodeSpec("26.X.*"), {
      kind: "version",
      prefix: "",
      numbers: [26],
      wildcards: ".X.*",
    });
  });

  it("reads aliases, in any case", () => {
    for (const alias of ["node", "Latest", "current", "stable", "lts/*", "LTS-latest"]) {
      assert.deepEqual(parseNodeSpec(alias), { kind: "newest" }, alias);
    }
    assert.deepEqual(parseNodeSpec("lts/Lithium"), { kind: "lts", line: "lithium" });
    assert.deepEqual(parseNodeSpec("lts/-1"), { kind: "lts", line: "-1" });
  });

  it("throws on anything else", () => {
    for (const spec of [">=26", "^26.1.0", "26.1.0.1", "26.x.x.x", "system", "lts/", "x"]) {
      assert.throws(() => parseNodeSpec(spec), /isn't a Node\.js version/, spec);
    }
  });
});

describe("nodeReleases", () => {
  it("lists releases newest first, without prereleases, with LTS codenames in lowercase", () => {
    assert.deepEqual(
      RELEASES.map(({ version, lts }) => `${version.join(".")} ${lts ?? "-"}`),
      [
        "27.1.0 -",
        "27.0.0 -",
        "26.2.0 lithium",
        "26.1.0 lithium",
        "26.0.0 -",
        "24.12.0 krypton",
        "24.11.1 krypton",
        "24.0.0 -",
      ],
    );
  });

  it("skips entries that aren't releases, and throws on anything but a list", () => {
    assert.deepEqual(nodeReleases([null, {}, { version: 26 }, { version: "v26.0.0", lts: "" }]), [
      { version: [26, 0, 0] },
    ]);
    assert.throws(() => nodeReleases({}), /isn't a list of releases/);
  });
});

describe("judgeNode", () => {
  const newest = { newest: true };
  const notFound = { notFound: true };

  it("passes a line of the newest LTS or a newer one, and wants a newer one for an older", () => {
    assert.deepEqual(judge("26"), newest);
    assert.deepEqual(judge("v27.x"), newest);
    assert.deepEqual(judge("24"), { latest: "26" });
    assert.deepEqual(judge("v24.x"), { latest: "v26.x" });
    assert.deepEqual(judge("22"), { latest: "26" });
  });

  it("wants the newest release of its line, as far as the spec goes", () => {
    assert.deepEqual(judge("26.2"), newest);
    assert.deepEqual(judge("26.2.0"), newest);
    assert.deepEqual(judge("v26.1.x"), { latest: "v26.2.x" });
    assert.deepEqual(judge("26.1.0"), { latest: "26.2.0" });
    assert.deepEqual(judge("27.0.0"), { latest: "27.1.0" });
    assert.deepEqual(judge("24.11.1"), { latest: "26.2.0" });
  });

  it('keeps to its own line with "allow": "minor"', () => {
    assert.deepEqual(judge("24", "minor"), newest);
    assert.deepEqual(judge("24.11.1", "minor"), { latest: "24.12.0" });
    assert.deepEqual(judge("24.12.0", "minor"), newest);
  });

  it("finds no release of a line or version Node.js hasn't released", () => {
    assert.deepEqual(judge("28"), notFound);
    assert.deepEqual(judge("26.3"), notFound);
    assert.deepEqual(judge("26.2.1"), notFound);
    assert.deepEqual(judge("20", "minor"), notFound);
  });

  it("passes the aliases for the newest", () => {
    assert.deepEqual(judge("node"), newest);
    assert.deepEqual(judge("lts/*"), newest);
    assert.deepEqual(judge("lts/lithium"), newest);
    assert.deepEqual(judge("lts/-0"), newest);
  });

  it("wants the newest LTS line for an older one", () => {
    assert.deepEqual(judge("lts/krypton"), { latest: "lts/lithium" });
    assert.deepEqual(judge("lts/-1"), { latest: "lts/*" });
    assert.deepEqual(judge("lts/krypton", "minor"), newest);
    assert.deepEqual(judge("lts/-1", "minor"), newest);
  });

  it("finds no LTS line Node.js hasn't had", () => {
    assert.deepEqual(judge("lts/hydrogen"), notFound);
    assert.deepEqual(judge("lts/-2"), notFound);
  });

  it("goes by the newest release when there's no LTS one, and finds nothing in no releases", () => {
    const current = nodeReleases([{ version: "v1.1.0" }, { version: "v2.0.0" }]);
    assert.deepEqual(judgeNode(parseNodeSpec("1"), current), { latest: "2" });
    assert.deepEqual(judgeNode(parseNodeSpec("lts/*"), current), newest);
    assert.deepEqual(judgeNode(parseNodeSpec("lts/-1"), current), notFound);
    assert.deepEqual(judgeNode(parseNodeSpec("node"), []), notFound);
    assert.deepEqual(judgeNode(parseNodeSpec("26"), []), notFound);
  });
});

describe("fetchNodeReleases", () => {
  let dist: Registry;
  let broken: Registry;

  before(async () => {
    dist = await startNodeDist([["v26.0.0", "Lithium"], ["v27.0.0-rc.1"]]);
    broken = await startNodeDist([], "not JSON");
  });

  after(async () => {
    await dist.close();
    await broken.close();
  });

  it("reads index.json from NODEJS_ORG_MIRROR, with or without a trailing slash", async () => {
    const expected = [{ version: [26, 0, 0], lts: "lithium" }];
    assert.deepEqual(await fetchNodeReleases({ NODEJS_ORG_MIRROR: dist.url }), expected);
    const bare = dist.url.replace(/\/$/, "");
    assert.deepEqual(await fetchNodeReleases({ NODEJS_ORG_MIRROR: bare }), expected);
  });

  it("names the address it can't read", async () => {
    await assert.rejects(
      fetchNodeReleases({ NODEJS_ORG_MIRROR: `${dist.url}missing` }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(
          error.message,
          `Can't read Node.js's releases from ${dist.url}missing/index.json`,
        );
        assert.ok(error.cause instanceof Error);
        assert.equal(error.cause.message, "HTTP 404");
        return true;
      },
    );
    await assert.rejects(fetchNodeReleases({ NODEJS_ORG_MIRROR: broken.url }), {
      message: `Can't read Node.js's releases from ${broken.url}index.json`,
    });
  });
});
