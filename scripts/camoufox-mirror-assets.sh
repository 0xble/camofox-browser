#!/usr/bin/env bash
# Select and validate the browser archives to mirror from an upstream release.
#
# Usage: camoufox-mirror-assets.sh <release.json> <owner/repo>
#
# <release.json> is the GitHub API release object. Prints one TSV line per
# asset to mirror: kind, name, download URL, size, sha256. Kind is `archive`
# for a browser zip and `upstream-manifest` for the release's manifest.json.
# Exits non-zero, printing why, when the release does not look like a normal
# browser release, so the mirror fails loudly instead of skipping assets.
#
# Upstream renamed Camoufox to Camoucat in v159.0-beta.45 (daijro/camoucat#1239),
# and the archives went from camoufox-<version>-<os>.<arch>.zip to
# camoucat-<version>-<os>.<arch>.zip. Both prefixes are accepted, but only one
# per release, only for the release's own version, and only for the 6 platforms
# upstream's release matrix builds (no lin.i686, mac.i686 or win.arm64).
#
# Requires: jq.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 <release.json> <owner/repo>" >&2
  exit 2
fi

release_json=$1
repository=$2
max_total_bytes=$((10 * 1024 * 1024 * 1024))

jq -r \
  --arg repository "$repository" \
  --argjson max_total_bytes "$max_total_bytes" '
  def fail($msg): error($msg);

  (.tag_name // fail("Release has no tag.")) as $tag
  | if ($tag | test("\\Av[0-9][0-9A-Za-z.-]*\\z")) then . else fail("Unexpected release tag: \($tag)") end
  | ($tag | ltrimstr("v")) as $version
  | "https://github.com/\($repository)/releases/download/\($tag)/" as $url_prefix
  | [.assets[]
      | . as $asset
      | if (.name | test("\\A[A-Za-z0-9._-]+\\z") | not) then fail("Unsafe upstream asset name: \(.name)") else . end
      | ([.name | capture("\\A(?<prefix>camoufox|camoucat)-(?<version>.+)-(?<platform>lin\\.arm64|lin\\.x86_64|mac\\.arm64|mac\\.x86_64|win\\.i686|win\\.x86_64)\\.zip\\z")] | first) as $parts
      | if $parts != null then
          if $parts.version != $version then
            fail("Asset \(.name) is not for release \($tag).")
          else {kind: "archive", prefix: $parts.prefix, asset: $asset} end
        elif .name == "manifest.json" then {kind: "upstream-manifest", prefix: null, asset: $asset}
        else fail("Unexpected upstream asset name: \(.name)") end
    ] as $selected
  | ($selected | map(select(.kind == "archive"))) as $archives
  | if ($archives | length) == 0 then fail("No browser archives found in upstream release \($tag).") else . end
  | if ($archives | map(.prefix) | unique | length) != 1 then
      fail("Release \($tag) mixes archive prefixes: \($archives | map(.prefix) | unique | join(", ")).")
    else . end
  | if ($selected | map(.asset.size) | add) > $max_total_bytes then
      fail("Upstream assets total \($selected | map(.asset.size) | add) bytes, above the 10 GiB safety limit.")
    else . end
  | $selected[]
  | .kind as $kind
  | .asset
  | if .state != "uploaded" then fail("Asset \(.name) is not fully uploaded (state \(.state)).") else . end
  | if ((.size | type) != "number" or .size <= 0) then fail("Asset \(.name) has no size.") else . end
  | if ((.digest // "") | test("\\Asha256:[0-9a-f]{64}\\z") | not) then fail("Asset \(.name) has no sha256 digest.") else . end
  | if .browser_download_url != ($url_prefix + .name) then
      fail("Asset \(.name) downloads from \(.browser_download_url), not \($repository) release \($tag).")
    else . end
  | [$kind, .name, .browser_download_url, (.size | tostring), (.digest | ltrimstr("sha256:"))]
  | @tsv
' "$release_json"
