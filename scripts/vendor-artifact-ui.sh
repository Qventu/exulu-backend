#!/bin/sh
# Refresh the offline CSS subset, including its license, from the published npm tarball.
# Run from the backend root, then run npm run generate:bundled-skills.
set -eu
dest="$PWD/src/skills/bundled/imp-artifact-apps/assets"
mkdir -p "$dest"
work="$(mktemp -d)"
cd "$work"
archive="$(npm pack daisyui@5.8.3 --silent --ignore-scripts)"
tar -xzf "$archive"
cd package
{
  echo '/*! daisyUI 5.8.3'
  cat LICENSE
  echo '*/'
  cat base/reset.css theme/light.css base/rootcolor.css base/rootscrolllock.css
  for component in button input textarea select checkbox radio range table badge alert modal loading progress; do
    cat "components/$component.css"
    echo
  done
} > "$work/daisyui.css"
gzip -n -9 -c "$work/daisyui.css" > "$dest/daisyui.css.gz"
