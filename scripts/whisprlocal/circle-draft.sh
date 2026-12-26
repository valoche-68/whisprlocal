#!/usr/bin/env bash
set +x
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
[[ $# == 2 ]] || fail "Usage: $0 RELEASE_DIRECTORY FULL_COMMIT_SHA"
sha=$2
[[ $sha =~ ^[0-9a-f]{40}$ ]] || fail "Expected a full commit SHA."

# The CircleCI draft job alone receives the restricted context. Local runs use gh's own login.
if [[ -n ${CIRCLECI:-} ]]; then
  [[ ${CIRCLE_BRANCH:-} == main && ${CIRCLE_SHA1:-} == "$sha" && -z ${CIRCLE_TAG:-} ]] ||
    fail "Expected this CircleCI build of main."
  [[ -n ${GH_TOKEN:-} ]] || fail "Missing GH_TOKEN from the restricted CircleCI context."
fi
[[ $(git rev-parse HEAD) == "$sha" ]] || fail "Checkout does not match the requested commit."
git diff --quiet HEAD -- package.json || fail "Uncommitted package.json changes."
version=$(node -p 'require("./package.json").version')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Expected a stable package.json version."

cd -- "$1"
packages=("WhisprLocal-$version-linux-x64."{deb,AppImage,tar.gz})
assets=("${packages[@]}" latest-linux.yml SHA256SUMS)
shopt -s dotglob nullglob
entries=(*)
[[ ${#entries[@]} == ${#assets[@]} ]] || fail "Expected exactly five release files."
for file in "${assets[@]}"; do
  [[ -f $file && -s $file && ! -L $file ]] || fail "Missing or invalid asset: $file"
done

# Accept only electron-builder's Linux metadata and hashes for these exact basenames.
# Stream the large packages once, without installing npm dependencies in the privileged job.
node --input-type=module - "$version" "${packages[@]}" <<'NODE'
import { createHash } from "node:crypto";
import { readFileSync, createReadStream, statSync } from "node:fs";
const [version, ...packages] = process.argv.slice(2);
const lines = file => readFileSync(file, "utf8").replace(/\n$/, "").split("\n");
const sums = [];
const hashes = new Map();
for (const name of packages) {
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  for await (const chunk of createReadStream(name)) {
    sha256.update(chunk);
    sha512.update(chunk);
  }
  sums.push(sha256.digest("hex") + "  " + name);
  hashes.set(name, sha512.digest("base64"));
}
if (lines("SHA256SUMS").sort().join("\n") !== sums.sort().join("\n")) {
  throw Error("SHA256SUMS does not match the three Linux packages.");
}
const manifest = lines("latest-linux.yml");
function check(ok) {
  if (!ok) throw Error("Invalid latest-linux.yml for this build.");
}
check(manifest.shift() === "version: " + version && manifest.shift() === "files:");
const listed = new Set();
while (manifest[0]?.startsWith("  - url: ")) {
  const name = manifest.shift().slice("  - url: ".length);
  check(hashes.has(name) && !listed.has(name));
  listed.add(name);
  check(manifest.shift() === "    sha512: " + hashes.get(name));
  check(manifest.shift() === "    size: " + statSync(name).size);
  if (/^    blockMapSize: \d+$/.test(manifest[0])) manifest.shift();
}
check(listed.has(packages[1]));
check([...listed].some(name => manifest[0] === "path: " + name && manifest[1] === "sha512: " + hashes.get(name)));
check(manifest.length === 2 || (manifest.length === 3 && /^releaseDate: .+$/.test(manifest[2])));
NODE

export GH_HOST=github.com GH_REPO=valoche-68/whisprlocal GH_PROMPT_DISABLED=1
unset GH_DEBUG
tag="v$version"
api="repos/$GH_REPO"
# An existing Git tag would take precedence over --target. A failed API call must abort.
ref=$(gh api "$api/git/matching-refs/tags/$tag" --jq ".[] | select(.ref == \"refs/tags/$tag\") | .ref")
[[ -z $ref ]] || fail "Git tag $tag already exists."
existing=$(gh api "$api/releases?per_page=100" --paginate \
  --jq ".[] | select(.tag_name == \"$tag\") | [.draft,.target_commitish] | @tsv")
main=$(gh api "$api/git/ref/heads/main" --jq '.object.sha')
[[ $main == "$sha" ]] || fail "The requested commit is not the current head of main."

if [[ -z $existing ]]; then
  gh release create "$tag" "${assets[@]}" --draft --target "$sha" --title "WhisprLocal $version" \
    --notes "Independent Linux x86_64 edition. Review the artifacts and checks before publishing this draft. See the repository for English and French documentation."
elif [[ $existing == $'true\t'"$sha" ]]; then
  gh release upload "$tag" "${assets[@]}" --clobber
else
  fail "Existing release $tag is not a unique draft for this commit."
fi
