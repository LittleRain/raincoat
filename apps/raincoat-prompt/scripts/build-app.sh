#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
export CLANG_MODULE_CACHE_PATH="${CLANG_MODULE_CACHE_PATH:-$PWD/.build/module-cache}"
mkdir -p "$CLANG_MODULE_CACHE_PATH"
flags=(--disable-sandbox --manifest-cache local --cache-path "$PWD/.build/cache"
    --config-path "$PWD/.build/config" --security-path "$PWD/.build/security")
swift build "${flags[@]}" --configuration release --product RaincoatPrompt
bin_path="$(swift build "${flags[@]}" --configuration release --show-bin-path)"

app="$PWD/dist/Raincoat Prompt.app"
rm -rf "$app/Contents/Resources"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
install -m 755 "$bin_path/RaincoatPrompt" "$app/Contents/MacOS/RaincoatPrompt"
install -m 644 assets/Info.plist "$app/Contents/Info.plist"
cp -R "$bin_path/RaincoatPrompt_PromptCore.bundle" "$app/Contents/Resources/"

identity="${RAINCOAT_CODESIGN_IDENTITY:-}"
if [ -z "$identity" ]; then
    identities="$(security find-identity -v -p codesigning 2>/dev/null || true)"
    if printf '%s\n' "$identities" | grep -q '"Raincoat Prompt Local Dev"'; then
        identity="Raincoat Prompt Local Dev"
    else
        identity="$(printf '%s\n' "$identities" | sed -n 's/.*"\(Apple Development[^"]*\)".*/\1/p' | head -n 1 || true)"
    fi
fi

if [ -n "$identity" ]; then
    codesign --force --sign "$identity" --identifier app.raincoat.prompt "$app"
    printf 'codesign identity: %s\n' "$identity" >&2
else
    codesign --force --sign - --identifier app.raincoat.prompt "$app"
    printf 'codesign identity: ad-hoc (-)\n' >&2
fi
printf '%s\n' "$app"
