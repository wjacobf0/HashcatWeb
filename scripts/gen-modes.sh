#!/usr/bin/env bash
# Regenerate app/modes.json from hashcat's --hash-info. Run after a hashcat upgrade.
set -e
cd "$(dirname "$0")/.."
source app/env.sh 2>/dev/null || true
LD="${HASHCAT_LD_LIBRARY_PATH:-/home/jake/miniconda3/envs/cryptocuda/lib:/home/jake/miniconda3/envs/cryptocuda/targets/x86_64-linux/lib}"
BIN="${HASHCAT_BIN:-hashcat/hashcat}"
LD_LIBRARY_PATH="$LD" "$BIN" --hash-info 2>/dev/null | node scripts/parse-modes.js > app/modes.json
echo "wrote app/modes.json ($(node -e 'console.log(require("./app/modes.json").length)') modes)"
