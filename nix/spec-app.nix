# `nix run .#spec` runs every Quint model check and differential test on the working tree.
# The differential tests need `npm ci` and `npm run build:server-deps` in the checkout.
{ pkgs }:

pkgs.writeShellApplication {
  name = "spec";
  runtimeInputs = [
    pkgs.git
    pkgs.nodejs_22
    pkgs.quint
  ];
  text = ''
    root=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
    if [ ! -f "$root/spec/run.mjs" ]; then
      echo "Run this inside the paseo checkout." >&2
      exit 2
    fi
    exec node "$root/spec/run.mjs" "$@"
  '';
}
