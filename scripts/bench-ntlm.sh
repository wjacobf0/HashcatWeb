#!/usr/bin/env bash
# Benchmark how fast hashcat can hash NTLM (hash mode 1000) on this box.
#
# Runs hashcat's built-in benchmark (-b -m 1000), which measures raw hashing
# throughput (no wordlist / no cracking), and prints a per-device and total
# hash rate in human-readable units.
#
# Honors the same env the web backend uses:
#   HASHCAT_BIN                 path to the hashcat binary
#   HASHCAT_LD_LIBRARY_PATH     CUDA 12.9 nvrtc libs (required for the RTX 5080)
#
# Usage:
#   scripts/bench-ntlm.sh            # all detected devices
#   scripts/bench-ntlm.sh -d 1       # only device 1 (pass-through hashcat args)
set -euo pipefail
cd "$(dirname "$0")/.."

MODE=1000          # NTLM
MODE_NAME="NTLM"

BIN="${HASHCAT_BIN:-hashcat/hashcat}"
LD="${HASHCAT_LD_LIBRARY_PATH:-/home/jake/miniconda3/envs/cryptocuda/lib:/home/jake/miniconda3/envs/cryptocuda/targets/x86_64-linux/lib}"

if [ ! -x "$BIN" ]; then
  echo "error: hashcat binary not found/executable at: $BIN" >&2
  exit 1
fi

echo "== hashcat $MODE_NAME (mode $MODE) benchmark =="
"$BIN" --version 2>/dev/null | sed 's/^/hashcat: /' || true
echo

# -b            benchmark mode
# -m 1000       NTLM
# --machine-readable  emit colon-separated per-device result lines:
#               deviceid:mode:field3:field4:exec_ms:speed_H_per_s
raw="$(LD_LIBRARY_PATH="$LD" "$BIN" -b -m "$MODE" --machine-readable "$@" 2>&1)" || {
  echo "$raw" >&2
  echo "error: hashcat benchmark failed (see output above)" >&2
  exit 1
}

echo "$raw" | awk -F: -v mode="$MODE" '
  function human(hps,   u, v) {
    split("H/s kH/s MH/s GH/s TH/s PH/s", u, " ");
    i = 1; v = hps + 0;
    while (v >= 1000 && i < 6) { v /= 1000; i++ }
    return sprintf("%8.2f %s", v, u[i]);
  }
  # Result lines look like: 1:1000:2827:14801:53.01:197522204019
  /^[0-9]+:/ && $2 == mode {
    dev = $1; ms = $5; hps = $6 + 0;
    total += hps; n++;
    printf("  device %s : %s   (kernel exec %.2f ms)\n", dev, human(hps), ms);
  }
  END {
    if (n == 0) { print "  (no benchmark result lines parsed)"; exit 1 }
    print  "  ------------------------------------------";
    printf("  TOTAL    : %s   across %d device(s)\n", human(total), n);
    printf("\nraw total: %.0f H/s\n", total);
  }
'
