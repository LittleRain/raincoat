#!/bin/zsh
set -euo pipefail
cd "$(dirname "$0")"
APP="$PWD/dist/任务接力.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$PWD/.build/module-cache"
swiftc -swift-version 5 -target "$(uname -m)-apple-macosx13.0" -O -module-cache-path "$PWD/.build/module-cache" -framework AppKit -framework SwiftUI -framework UserNotifications -framework ServiceManagement -framework Security native/main.swift native/MiniMaxKeychain.swift native/AppEditing.swift -o "$APP/Contents/MacOS/TaskRelay"
cp quota_companion.py "$APP/Contents/Resources/quota_companion.py"
mkdir -p "$APP/Contents/Resources/dsh-plugin"
for SOURCE in package.json index.mjs core.mjs credentials.mjs cordis.patch.yml; do
    cp "dsh-plugin/$SOURCE" "$APP/Contents/Resources/dsh-plugin/$SOURCE"
done
if [[ -f assets/quota-resume.png ]]; then
    ICONSET="$PWD/.build/AppIcon.iconset"
    mkdir -p "$ICONSET"
    for SIZE in 16 32 128 256 512; do
        sips -z "$SIZE" "$SIZE" assets/quota-resume.png --out "$ICONSET/icon_${SIZE}x${SIZE}.png" >/dev/null
        DOUBLE=$((SIZE * 2))
        sips -z "$DOUBLE" "$DOUBLE" assets/quota-resume.png --out "$ICONSET/icon_${SIZE}x${SIZE}@2x.png" >/dev/null
    done
    # Package PNG representations directly into the standard ICNS container.
    python3 - "$ICONSET" "$APP/Contents/Resources/AppIcon.icns" <<'PYICON'
import struct
import sys
from pathlib import Path
source = Path(sys.argv[1])
representations = [("icp4", "16x16"), ("icp5", "32x32"), ("icp6", "32x32@2x"),
                   ("ic07", "128x128"), ("ic08", "256x256"), ("ic09", "512x512"),
                   ("ic10", "512x512@2x"), ("ic11", "16x16@2x"),
                   ("ic12", "32x32@2x"), ("ic13", "128x128@2x"), ("ic14", "256x256@2x")]
chunks = []
for kind, name in representations:
    data = (source / f"icon_{name}.png").read_bytes()
    chunks.append(kind.encode("ascii") + struct.pack(">I", len(data) + 8) + data)
body = b"".join(chunks)
Path(sys.argv[2]).write_bytes(b"icns" + struct.pack(">I", len(body) + 8) + body)
PYICON
else
    cp /System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericApplicationIcon.icns \
        "$APP/Contents/Resources/AppIcon.icns"
fi
cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>TaskRelay</string>
<key>CFBundleIdentifier</key><string>local.raincoat.codex-companion</string>
<key>CFBundleName</key><string>任务接力</string>
<key>CFBundleDisplayName</key><string>任务接力</string>
<key>CFBundleShortVersionString</key><string>0.7.0</string>
<key>CFBundleVersion</key><string>12</string>
<key>CFBundleIconFile</key><string>AppIcon</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppleEventsUsageDescription</key><string>用于在 Terminal 中打开 Antigravity 原会话</string>
</dict></plist>
PLIST
codesign --force --sign - "$APP"
"$APP/Contents/MacOS/TaskRelay" --smoke-test
"$APP/Contents/MacOS/TaskRelay" --editing-smoke-test
printf '%s\n' "$APP"
