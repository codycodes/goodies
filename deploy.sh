#!/bin/sh
# Copy Goodies to Home Assistant's www folder (served at /local/goodies/)
# and install the HA package. Needs the HA config share mounted at /Volumes/config.
set -e
HA=${HA_CONFIG:-/Volumes/config}
SRC=$(cd "$(dirname "$0")" && pwd)
[ -d "$HA/www" ] || { echo "Mount the HA config share first: open smb://hassio@homeassistant.local/config"; exit 1; }

# Bump the service worker cache so phones pick up the new files.
STAMP=$(date +%Y%m%d%H%M%S)
mkdir -p "$HA/www/goodies/vendor/zxing"
for f in index.html app.css app.js manifest.webmanifest icon.svg icon-180.png icon-512.png; do
  cp "$SRC/$f" "$HA/www/goodies/$f"
done
sed "s/const CACHE = 'goodies-v1';/const CACHE = 'goodies-$STAMP';/" "$SRC/sw.js" > "$HA/www/goodies/sw.js"
cp "$SRC/vendor/zxing/"* "$HA/www/goodies/vendor/zxing/"

if [ "$1" = "--with-package" ]; then
  cp "$SRC/ha/goodies.yaml" "$HA/packages/goodies.yaml"
  echo "Installed packages/goodies.yaml: reload Template entities and Automations (or restart HA)."
fi
echo "Deployed to $HA/www/goodies (cache goodies-$STAMP)"
