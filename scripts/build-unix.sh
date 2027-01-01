#!/usr/bin/env bash
# Build the desktop app and its local plugin from the same verified companion APK.
set -euo pipefail
cd "$(dirname "$0")/.."
host=$(rustc -vV | sed -n 's/^host: //p')
target=${AAPHONE_TARGET:-$host}
if [[ -n "${AAPHONE_EXPECT_HOST:-}" && "$host" != "$AAPHONE_EXPECT_HOST" ]]; then
  echo "Expected $AAPHONE_EXPECT_HOST, runner uses $host" >&2
  exit 1
fi
case "$target" in
  x86_64-unknown-linux-gnu) os=linux; arch=x64; machine=amd64 ;;
  aarch64-unknown-linux-gnu) os=linux; arch=arm64; machine=arm64 ;;
  x86_64-apple-darwin) os=macos; arch=x64; machine=x86_64 ;;
  aarch64-apple-darwin) os=macos; arch=arm64; machine=arm64 ;;
  *) echo "Unsupported target $target" >&2; exit 1 ;;
esac
if [[ ! -s src-tauri/resources/aaphone.apk ]]; then
  echo "Place the checked companion APK at src-tauri/resources/aaphone.apk first." >&2
  exit 1
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/aaphone.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
if [[ "$os" == macos ]]; then
  # Only generated at build time, from the existing desktop icon.
  icons="$work/AAPhone.iconset"
  mkdir "$icons"
  for n in 16 32 128 256 512; do
    sips -z "$n" "$n" src-tauri/icons/icon.png --out "$icons/icon_${n}x${n}.png" >/dev/null
    sips -z "$((n*2))" "$((n*2))" src-tauri/icons/icon.png --out "$icons/icon_${n}x${n}@2x.png" >/dev/null
  done
  iconutil -c icns "$icons" -o src-tauri/icons/generated.icns
  bundle=app
else
  bundle=deb
fi

if [[ "${1:-}" == --check || ! -x node_modules/.bin/tauri ]]; then
  npm ci --no-audit --no-fund
fi
if [[ "${1:-}" == --check ]]; then
  cargo fmt --all -- --check
  cargo clippy --workspace --all-targets --locked -- -D warnings
  cargo test --workspace --locked
  cargo build --locked -p aaphone-mcp
  npm run lint
  npm test
fi
CARGO_ENCODED_RUSTFLAGS="$(node scripts/release-paths.mjs)"
export CARGO_ENCODED_RUSTFLAGS
export CFLAGS="${CFLAGS:-} -ffile-prefix-map=$HOME=/home/build -ffile-prefix-map=$PWD=/build/aaphone"
export CXXFLAGS="${CXXFLAGS:-} -ffile-prefix-map=$HOME=/home/build -ffile-prefix-map=$PWD=/build/aaphone"
cargo build --locked --release --target "$target" -p aaphone-mcp
CARGO_BUILD_TARGET="$target" node scripts/notices.mjs
export AAPHONE_BUNDLED_MCP="$PWD/target/$target/release/aaphone-mcp"
if [[ "$os" == macos ]]; then
  codesign --force --sign - --timestamp=none "$AAPHONE_BUNDLED_MCP"
fi
npm run tauri -- build --ci --target "$target" --config scripts/installer.json --bundles "$bundle" -- --locked

release="target/$target/release"
node scripts/release-paths.mjs --check "$release/aaphone" "$release/aaphone-mcp"
version=$(node -p 'require("./package.json").version')
name="AAPhone-$os-$arch"
package="$work/$name"
out="$PWD/out/$os-$arch"
mkdir -p "$package/scripts" "$out"
cp out/THIRD-PARTY.txt "$package/"
cp src-tauri/resources/aaphone.apk "$package/AAPhone.apk"
cp scripts/{install-plugin.mjs,plugin-files.json,check-codex.mjs,check-phone.mjs,companion-labels.mjs} "$package/scripts/"
node --input-type=module - "$package" "$release/aaphone-mcp" <<'NODE'
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stagePlugin } from './scripts/install-plugin.mjs'
const [folder, binary] = process.argv.slice(2)
for (const file of JSON.parse(readFileSync('scripts/plugin-files.json', 'utf8')).portableDocs) {
  const dest = join(folder, file)
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(file, dest)
}
stagePlugin(folder, binary)
NODE
plugin="$package/plugins/aaphone/bin/aaphone-mcp"
test -x "$plugin"
if [[ "$os" == linux ]]; then
  installer="AAPhone_${version}_$machine.deb"
  deb=("$release/bundle/deb/"*"_${version}_$machine.deb")
  [[ ${#deb[@]} == 1 && -s "${deb[0]}" ]]
  [[ "$(dpkg-deb -f "${deb[0]}" Architecture)" == "$machine" ]]
  [[ "$(dpkg-deb -f "${deb[0]}" Version)" == "$version" ]]
  dpkg-deb -x "${deb[0]}" "$work/unpacked"
  desktop="$work/unpacked/usr/bin/aaphone"
  test -x "$desktop"
  # Tauri stamps just the DEB bundle marker and restores the portable executable.
  node --input-type=module - "$release/aaphone" "$desktop" <<'NODE'
import { readFileSync } from 'node:fs'
const original = readFileSync(process.argv[2])
const deb = readFileSync(process.argv[3])
const marker = 'TAURI_BUNDLE_TYPE_VAR_'
const offset = original.indexOf(marker + 'UNK')
if (offset < 0) throw new Error('Tauri bundle marker missing')
original.write('DEB', offset + marker.length)
if (!original.equals(deb)) throw new Error('Unexpected change in the bundled executable')
NODE
  cmp "$work/unpacked/usr/lib/AAPhone/THIRD-PARTY.txt" out/THIRD-PARTY.txt
  cmp "$work/unpacked/usr/lib/AAPhone/LICENSE" LICENSE
  cmp "$work/unpacked/usr/lib/AAPhone/NOTICE" NOTICE
  cmp "$work/unpacked/usr/lib/AAPhone/scrcpy-LICENSE.txt" crates/core/assets/scrcpy-LICENSE.txt
  cp "$release/aaphone" "$package/aaphone"
  for bin in "$desktop" "$plugin"; do
    case "$arch" in
      x64) file "$bin" | grep -F 'x86-64' ;;
      arm64) file "$bin" | grep -F 'ARM aarch64' ;;
    esac
  done
  cp "${deb[0]}" "$out/$installer"
else
  installer="AAPhone_${version}_$arch.dmg"
  app="$release/bundle/macos/AAPhone.app"
  cmp "$app/Contents/Resources/LICENSE" LICENSE
  cmp "$app/Contents/Resources/NOTICE" NOTICE
  cmp "$app/Contents/Resources/THIRD-PARTY.txt" out/THIRD-PARTY.txt
  # lipo treats all arguments after -verify_arch as architecture names.
  for bin in "$app/Contents/MacOS/aaphone" "$plugin"; do
    lipo "$bin" -verify_arch "$machine"
  done
  codesign --verify --strict "$plugin"
  codesign --verify --deep --strict "$app"
  ditto "$app" "$package/AAPhone.app"
  mkdir "$work/image"
  ditto "$app" "$work/image/AAPhone.app"
  ln -s /Applications "$work/image/Applications"
  hdiutil create -quiet -ov -format UDZO -volname AAPhone -srcfolder "$work/image" "$out/$installer"
  hdiutil verify "$out/$installer"
fi
if [[ "$target" == "$host" ]]; then
  AAPHONE_DATA_DIR="$work/check" AAPHONE_ADB="$work/no-adb" \
    node "$package/plugins/aaphone/skills/android-phone/scripts/phone.mjs" --list > "$work/tools.json"
  node -e 'if(!require(process.argv[1]).some(t => t.name === "android_devices")) process.exit(1)' "$work/tools.json"
fi
tar -C "$work" -czf "$out/$name.tar.gz" "$name"
tar -tzf "$out/$name.tar.gz" > "$work/contents"
grep -Fx "$name/plugins/aaphone/.mcp.json" "$work/contents"
grep -Fx "$name/plugins/aaphone/bin/aaphone-mcp" "$work/contents"
cd "$out"
if [[ "$os" == macos ]]; then
  shasum -a 256 "$installer" "$name.tar.gz" > SHA256SUMS
  shasum -a 256 -c SHA256SUMS
else
  sha256sum "$installer" "$name.tar.gz" > SHA256SUMS
  sha256sum -c SHA256SUMS
fi
