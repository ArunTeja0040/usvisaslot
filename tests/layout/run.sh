#!/usr/bin/env bash
# #99 Serve the real dashboard outside the extension, so its layout can be
# measured at a given screen width instead of reasoned about.
#
# The dashboard needs chrome.storage and a profile list before it renders
# anything, so stub.js fakes both with ~20 clients shaped like real ones —
# long usernames, prices with a per-person suffix, portal appointment dates.
# Everything else is the real dashboard.html, dashboard.css and dashboard.js.
#
#   tests/layout/run.sh          # serves on :8778, prints the URL
#
# Then open that URL, set the viewport, and run the audit in README.md.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
ext="$here/../../extension"
out="${TMPDIR:-/tmp}/slothunter-layout-$$"

mkdir -p "$out"
cp -R "$ext/dashboard.html" "$ext/css" "$ext/js" "$out/"
cp "$here/stub.js" "$out/js/_stub.js"

# Load the stub before any real script, so chrome.* exists by the time
# dashboard.js runs.
python3 - "$out/dashboard.html" <<'PY'
import sys, pathlib
p = pathlib.Path(sys.argv[1]); s = p.read_text()
anchor = '<script src="js/supabase-sync.js"></script>'
if anchor not in s:
    raise SystemExit("dashboard.html no longer loads supabase-sync.js first — update run.sh")
p.write_text(s.replace(anchor, '<script src="js/_stub.js"></script>\n  ' + anchor, 1))
PY

echo "serving $out"
echo "  http://localhost:8778/dashboard.html"
cd "$out" && exec python3 -m http.server 8778
