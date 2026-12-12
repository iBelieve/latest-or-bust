#!/usr/bin/env bash
# Installs latest-or-bust as npm would publish it, into a throwaway directory
# with npm, and runs the installed command on a throwaway repository against
# the real registry: once with a dependency at its newest release, which must
# pass, and once with an old one, which must fail; then the same for the
# package manager in packageManager and Node.js in .node-version, against the
# registry and nodejs.org. That catches what the tests
# can't, since they run src/ in place: a file left out of the package, a
# runtime dependency listed under devDependencies, or ncurc.mjs not found
# from node_modules.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# prepack builds dist/. --loglevel=error rather than --silent, which would
# hide npm's error if it failed.
tarball="$(cd "$root" && npm pack --loglevel=error --pack-destination "$work" | tail -n 1)"
mkdir "$work/install"
(cd "$work/install" && npm init -y >/dev/null && npm install --loglevel=error --no-audit --no-fund "$work/$tarball")
cli="$work/install/node_modules/.bin/latest-or-bust"

expected="$(node -p 'require(process.argv[1]).version' "$root/package.json")"
if [ "$("$cli" --version)" != "$expected" ]; then
  echo "::error::The installed latest-or-bust --version doesn't print $expected"
  exit 1
fi

project="$work/project"
mkdir "$project"
cd "$project"
git init -q
commit() {
  git add -A
  git -c user.name=smoke -c user.email=smoke@example.com -c commit.gpgsign=false commit -qm "$1"
}
manifest() {
  printf '{ "name": "smoke", "private": true, %s"dependencies": { %s } }\n' "${2:-}" "$1" >package.json
}

manifest ""
commit "No dependencies"
newest="$(npm view yaml version)"
manifest "\"yaml\": \"^$newest\""
if ! "$cli" HEAD; then
  echo "::error::latest-or-bust failed on yaml ^$newest, the newest release"
  exit 1
fi

manifest '"yaml": "^1.0.0"'
if output="$("$cli" HEAD 2>&1)"; then
  echo "$output"
  echo "::error::latest-or-bust passed yaml ^1.0.0, which isn't the newest release"
  exit 1
fi
echo "$output"
# Failing for another reason (the registry unreachable, a crash) isn't a pass.
if ! grep -qF 'yaml  ^1.0.0 → ' <<<"$output"; then
  echo "::error::latest-or-bust failed on yaml ^1.0.0, but didn't report it as behind the newest release"
  exit 1
fi

# Against the same base, with no dependencies.
npm="$(npm view npm version)"
manifest "" "\"packageManager\": \"npm@$npm\", "
echo "lts/*" >.node-version
if ! "$cli" HEAD; then
  echo "::error::latest-or-bust failed on npm@$npm, the newest release, and Node.js lts/*"
  exit 1
fi

manifest "" '"packageManager": "npm@9.0.0", '
echo "18" >.node-version
if output="$("$cli" HEAD 2>&1)"; then
  echo "$output"
  echo "::error::latest-or-bust passed npm@9.0.0 and Node.js 18, which aren't the newest releases"
  exit 1
fi
echo "$output"
if ! grep -qF 'npm  npm@9.0.0 → npm@' <<<"$output" || ! grep -qF 'node  18 → ' <<<"$output"; then
  echo "::error::latest-or-bust failed on npm@9.0.0 and Node.js 18, but didn't report both as behind the newest release"
  exit 1
fi
echo "The installed package passes the newest releases and fails old ones."
