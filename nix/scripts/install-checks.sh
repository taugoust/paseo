# Checks the installed package. Run from the build directory.
# Usage: install-checks.sh <output>
set -euo pipefail

out="$1"
install="$out/lib/paseo"

PASEO_INSTALL="$install" node --test nix/tests/plugin-bundled-tool-presentation.test.mjs
PASEO_INSTALL="$install" node nix/tests/installed-daemon-smoke.mjs "$out/bin/paseo"
