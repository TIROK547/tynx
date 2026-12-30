#!/bin/sh
# Usage: scripts/bloodify/build.sh /path/to/bloodify (Blood 0.0.23, clang and wasm-ld)
set -eu
source_dir=${1:?provide a local Bloodify checkout}
revision=8e0915f06dec57738e9caffecf6fb62f1ccc2d90
here=$(cd "$(dirname "$0")" && pwd)
target="$here/../../services/frontend/static/vendor/bloodify"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git -C "$source_dir" archive "$revision" visuals | tar -x -C "$tmp"
mkdir -p "$tmp/ear/page"
for file in package ear beat drums drop parts fft cover; do
    cp "$tmp/visuals/$file.blood" "$tmp/ear/"
done
cp "$tmp/visuals/page/package.blood" "$tmp/ear/page/"
cp "$here/bridge.blood" "$tmp/ear/page/"
cd "$tmp"
cat >workspace.blood <<'END'
Workspace {
    members: ["ear", "ear/page"]
    toolchain: "0.0.23"
}
END
# Only the palette token type is needed from Blood's shader compiler.
sed -i 's/shader\.Setting/Setting/g' ear/cover.blood
echo 'pub struct Setting { pub name: str, pub value: str }' >>ear/cover.blood
sed -i 's/deps: .*/deps: []/' ear/package.blood
sed -i '/name: "shader"/d' ear/page/package.blood
blood build visuals.page --emit cdylib --target wasm32-unknown-unknown -o "$target/ear.wasm"
chmod 644 "$target/ear.wasm"
